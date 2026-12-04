'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');

const { spawnInWorker } = require('../src/services/codex/worker-spawn');

function collect(stream) {
  let value = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => { value += chunk; });
  return () => value;
}

test('worker spawn proxies stdin, stdout, stderr, and lifecycle events', async () => {
  const child = spawnInWorker(process.execPath, ['-e', [
    "let input='';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', chunk => { input += chunk; });",
    "process.stdin.on('end', () => { process.stdout.write(String(input.length)); process.stderr.write('diagnostic'); });",
  ].join('')], { stdio: ['pipe', 'pipe', 'pipe'] });
  const stdout = collect(child.stdout), stderr = collect(child.stderr);
  let spawnCount = 0, exitCount = 0, closeCount = 0;
  child.on('spawn', () => { spawnCount += 1; });
  child.on('exit', () => { exitCount += 1; });
  child.on('close', () => { closeCount += 1; });
  child.stdin.end('x'.repeat(256 * 1024), 'utf8');
  const [code, signal] = await once(child, 'close');
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.equal(stdout(), String(256 * 1024));
  assert.equal(stderr(), 'diagnostic');
  assert.equal(spawnCount, 1);
  assert.equal(exitCount, 1);
  assert.equal(closeCount, 1);
});

test('worker spawn bounds output until a paused consumer resumes', async () => {
  const bytes = 4 * 1024 * 1024;
  const child = spawnInWorker(process.execPath, ['-e', `process.stdout.write(Buffer.alloc(${bytes}, 120))`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.on('error', () => {});
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(child.stdout.readableLength <= 128 * 1024);
  let received = 0;
  child.stdout.on('data', chunk => { received += chunk.length; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.equal(received, bytes);
});

test('worker spawn queues an immediate kill without blocking the caller', async () => {
  const child = spawnInWorker(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.on('error', () => {});
  assert.equal(child.kill(), true);
  await once(child, 'close');
  assert.equal(child.killed, true);
  assert.equal(child.kill(), false);
});

test('worker spawn forwards a spawn failure once and still closes', async () => {
  const missing = process.platform === 'win32'
    ? 'Z:\\definitely-missing-codex-worker-test.exe'
    : '/definitely-missing-codex-worker-test';
  const child = spawnInWorker(missing, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  let errors = 0, closes = 0;
  child.stdout.resume();
  child.stderr.resume();
  const stdoutEnded = once(child.stdout, 'end');
  const stderrEnded = once(child.stderr, 'end');
  const error = new Promise(resolve => child.once('error', value => { errors += 1; resolve(value); }));
  const closed = new Promise(resolve => child.once('close', (...value) => { closes += 1; resolve(value); }));
  const [failure, close] = await Promise.all([error, closed, stdoutEnded, stderrEnded]);
  assert.match(failure.message, /ENOENT|not found|spawn/i);
  assert.equal(close[1], null);
  assert.ok(close[0] === null || Number.isInteger(close[0]));
  assert.equal(errors, 1);
  assert.equal(closes, 1);
  assert.equal(child.stdout.readableEnded, true);
  assert.equal(child.stderr.readableEnded, true);
});

test('worker failure cleanup kills a known live child before closing the proxy', async () => {
  const child = spawnInWorker(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.on('error', () => {});
  await once(child, 'spawn');
  const pid = child.pid;
  child._handleWorkerFailure(new Error('simulated worker failure'));
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.throws(() => process.kill(pid, 0));
});
