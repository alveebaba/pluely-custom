'use strict';

const { spawn } = require('node:child_process');
const { parentPort, workerData } = require('node:worker_threads');

const cancellation = new Int32Array(workerData.cancellation);
let child = null;
let childClosed = false;
let outputSequence = 0;
const pendingOutput = { stdout: null, stderr: null };

function serializeError(error) {
  if (!error || typeof error !== 'object') {
    return { name: 'Error', message: String(error || 'Codex process worker failed.') };
  }
  const result = {
    name: typeof error.name === 'string' ? error.name : 'Error',
    message: typeof error.message === 'string' ? error.message : 'Codex process worker failed.',
  };
  if (typeof error.stack === 'string') result.stack = error.stack;
  for (const key of ['code', 'errno', 'syscall', 'path']) {
    if (typeof error[key] === 'string' || typeof error[key] === 'number') result[key] = error[key];
  }
  if (Array.isArray(error.spawnargs)) result.spawnargs = error.spawnargs.map(value => String(value));
  return result;
}

function post(message) {
  try { parentPort.postMessage(message); } catch (_) { /* parent is already gone */ }
}

function killChild(signal = 'SIGTERM') {
  if (!child || childClosed) return false;
  try { return child.kill(signal); } catch (_) { return false; }
}

function acknowledge(id, error = null) {
  post({ type: 'stdin-ack', id, error: error ? serializeError(error) : null });
}

function forwardOutput(name, stream, chunk) {
  const id = ++outputSequence;
  pendingOutput[name] = id;
  stream.pause();
  post({ type: name, id, chunk });
}

parentPort.on('message', message => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'kill') {
    Atomics.store(cancellation, 0, 1);
    killChild(typeof message.signal === 'string' ? message.signal : 'SIGTERM');
    return;
  }
  if (message.type === 'output-ack') {
    const stream = message.stream === 'stderr' ? child?.stderr : child?.stdout;
    if (stream && pendingOutput[message.stream] === message.id) {
      pendingOutput[message.stream] = null;
      stream.resume();
    }
    return;
  }
  if (message.type === 'stdin-write') {
    if (!child || childClosed || !child.stdin || child.stdin.destroyed) {
      acknowledge(message.id, new Error('Codex stdin is unavailable.'));
      return;
    }
    try {
      child.stdin.write(Buffer.from(message.chunk || []), error => acknowledge(message.id, error));
    } catch (error) {
      acknowledge(message.id, error);
    }
    return;
  }
  if (message.type === 'stdin-end') {
    if (!child || childClosed || !child.stdin || child.stdin.destroyed) {
      acknowledge(message.id);
      return;
    }
    try { child.stdin.end(() => acknowledge(message.id)); }
    catch (error) { acknowledge(message.id, error); }
  }
});

parentPort.once('close', () => killChild());
process.once('exit', () => killChild());

try {
  child = spawn(workerData.command, workerData.args, workerData.options);
  child.once('spawn', () => post({ type: 'spawn', pid: child.pid }));
  if (child.stdout) {
    child.stdout.on('data', chunk => forwardOutput('stdout', child.stdout, chunk));
    child.stdout.once('end', () => post({ type: 'stdout-end' }));
  } else post({ type: 'stdout-end' });
  if (child.stderr) {
    child.stderr.on('data', chunk => forwardOutput('stderr', child.stderr, chunk));
    child.stderr.once('end', () => post({ type: 'stderr-end' }));
  } else post({ type: 'stderr-end' });
  if (child.stdin) child.stdin.on('error', error => post({ type: 'stdin-error', error: serializeError(error) }));
  child.once('error', error => post({ type: 'error', error: serializeError(error) }));
  child.once('exit', (code, signal) => post({ type: 'exit', code, signal }));
  child.once('close', (code, signal) => {
    childClosed = true;
    post({ type: 'close', code, signal });
    setImmediate(() => parentPort.close());
  });
  if (Atomics.load(cancellation, 0)) killChild();
} catch (error) {
  killChild();
  childClosed = true;
  post({ type: 'error', error: serializeError(error) });
  post({ type: 'close', code: null, signal: null });
  setImmediate(() => parentPort.close());
}
