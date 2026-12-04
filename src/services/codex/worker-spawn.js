'use strict';

const { EventEmitter } = require('node:events');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const { Worker } = require('node:worker_threads');

const WORKER_PATH = path.join(__dirname, 'worker-spawn.worker.js');
const activeChildren = new Set();
let cleanupInstalled = false;

function deserializeError(value, fallback = 'Codex process worker failed.') {
  const error = new Error(value && typeof value.message === 'string' ? value.message : fallback);
  if (value && typeof value === 'object') {
    if (typeof value.name === 'string') error.name = value.name;
    if (typeof value.stack === 'string') error.stack = value.stack;
    for (const key of ['code', 'errno', 'syscall', 'path']) {
      if (typeof value[key] === 'string' || typeof value[key] === 'number') error[key] = value[key];
    }
    if (Array.isArray(value.spawnargs)) error.spawnargs = [...value.spawnargs];
  }
  return error;
}

function cloneSpawnOptions(options = {}) {
  const result = {};
  for (const key of ['cwd', 'shell', 'windowsHide', 'windowsVerbatimArguments', 'detached', 'uid', 'gid']) {
    if (options[key] !== undefined) result[key] = options[key];
  }
  result.stdio = Array.isArray(options.stdio) ? [...options.stdio] : ['pipe', 'pipe', 'pipe'];
  if (options.env && typeof options.env === 'object') result.env = { ...options.env };
  return result;
}

function installProcessCleanup() {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.once('exit', () => {
    for (const child of activeChildren) child._killKnownProcess();
  });
}

class WorkerStdin extends Writable {
  constructor(send) {
    super();
    this._send = send;
    this._sequence = 0;
    this._callbacks = new Map();
    this._remoteClosed = false;
  }

  _request(type, chunk, callback) {
    if (this._remoteClosed) {
      callback(new Error('Codex stdin is closed.'));
      return;
    }
    const id = ++this._sequence;
    this._callbacks.set(id, callback);
    try {
      this._send({ type, id, ...(chunk ? { chunk } : {}) });
    } catch (error) {
      this._callbacks.delete(id);
      callback(error);
    }
  }

  _write(chunk, _encoding, callback) {
    this._request('stdin-write', Buffer.from(chunk), callback);
  }

  _final(callback) {
    this._request('stdin-end', null, callback);
  }

  acknowledge(id, serializedError) {
    const callback = this._callbacks.get(id);
    if (!callback) return;
    this._callbacks.delete(id);
    callback(serializedError ? deserializeError(serializedError, 'Could not write to Codex.') : null);
  }

  remoteError(serializedError) {
    const error = deserializeError(serializedError, 'Codex stdin closed unexpectedly.');
    if (!this.destroyed) this.destroy(error);
  }

  remoteClose() {
    if (this._remoteClosed) return;
    this._remoteClosed = true;
    const error = new Error('Codex stdin closed before the pending write completed.');
    for (const callback of this._callbacks.values()) callback(error);
    this._callbacks.clear();
    if (!this.destroyed) this.destroy();
  }
}

class WorkerChildProcess extends EventEmitter {
  constructor(command, args = [], options = {}) {
    super();
    installProcessCleanup();
    this.pid = undefined;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this._closed = false;
    this._exitEmitted = false;
    this._errorEmitted = false;
    this._killRequested = false;
    this._cancellationBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    this._cancellation = new Int32Array(this._cancellationBuffer);
    this._worker = new Worker(WORKER_PATH, {
      workerData: {
        command: String(command),
        args: Array.isArray(args) ? args.map(value => String(value)) : [],
        options: cloneSpawnOptions(options),
        cancellation: this._cancellationBuffer,
      },
    });
    this.stdin = new WorkerStdin(message => this._worker.postMessage(message));
    activeChildren.add(this);
    this._worker.on('message', message => this._handleMessage(message));
    this._worker.once('error', error => this._handleWorkerFailure(error));
    this._worker.once('exit', code => {
      if (!this._closed) {
        this._killKnownProcess();
        this._handleWorkerFailure(new Error(`Codex process worker exited unexpectedly (${code}).`));
      }
    });
  }

  _emitError(error) {
    if (this._errorEmitted) return;
    this._errorEmitted = true;
    this.emit('error', error);
  }

  _endOutput(stream) {
    if (!stream.writableEnded) stream.end();
  }

  _handleMessage(message) {
    if (!message || typeof message !== 'object' || this._closed) return;
    if (message.type === 'spawn') {
      this.pid = Number.isInteger(message.pid) && message.pid > 0 ? message.pid : undefined;
      this.emit('spawn');
      if (this._killRequested) this._postKill();
      return;
    }
    if (message.type === 'stdout') {
      this._writeOutput('stdout', this.stdout, message);
      return;
    }
    if (message.type === 'stderr') {
      this._writeOutput('stderr', this.stderr, message);
      return;
    }
    if (message.type === 'stdout-end') { this._endOutput(this.stdout); return; }
    if (message.type === 'stderr-end') { this._endOutput(this.stderr); return; }
    if (message.type === 'stdin-ack') { this.stdin.acknowledge(message.id, message.error); return; }
    if (message.type === 'stdin-error') { this.stdin.remoteError(message.error); return; }
    if (message.type === 'error') {
      this._emitError(deserializeError(message.error));
      return;
    }
    if (message.type === 'exit') {
      this.exitCode = message.code;
      this.signalCode = message.signal;
      if (!this._exitEmitted) {
        this._exitEmitted = true;
        this.emit('exit', message.code, message.signal);
      }
      return;
    }
    if (message.type === 'close') this._finishClose(message.code, message.signal);
  }

  _finishClose(code, signal) {
    if (this._closed) return;
    this._closed = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdin.remoteClose();
    this._endOutput(this.stdout);
    this._endOutput(this.stderr);
    activeChildren.delete(this);
    this.emit('close', code, signal);
  }

  _writeOutput(name, stream, message) {
    const acknowledge = () => {
      try { this._worker.postMessage({ type: 'output-ack', stream: name, id: message.id }); }
      catch (_) { /* worker already exited */ }
    };
    if (stream.writableEnded || stream.destroyed) {
      acknowledge();
      return;
    }
    try {
      if (stream.write(Buffer.from(message.chunk || []))) acknowledge();
      else stream.once('drain', acknowledge);
    } catch (_) {
      acknowledge();
    }
  }

  _handleWorkerFailure(error) {
    if (this._closed) return;
    this._killRequested = true;
    Atomics.store(this._cancellation, 0, 1);
    this._postKill();
    this._killKnownProcess();
    this._emitError(error instanceof Error ? error : deserializeError(error));
    if (!this._exitEmitted) {
      this._exitEmitted = true;
      this.emit('exit', null, null);
    }
    this._finishClose(null, null);
  }

  _postKill(signal = 'SIGTERM') {
    try { this._worker.postMessage({ type: 'kill', signal }); } catch (_) { /* worker already exited */ }
  }

  _killKnownProcess() {
    if (!Number.isInteger(this.pid) || this.pid <= 0) return;
    try { process.kill(this.pid); } catch (_) { /* process already exited */ }
  }

  kill(signal = 'SIGTERM') {
    if (this._closed) return false;
    this.killed = true;
    this._killRequested = true;
    Atomics.store(this._cancellation, 0, 1);
    this._postKill(signal);
    return true;
  }
}

function spawnInWorker(command, args, options) {
  return new WorkerChildProcess(command, args, options);
}

module.exports = { WorkerChildProcess, spawnInWorker };
