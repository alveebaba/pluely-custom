'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function chatHandler(interviewCopilot = null) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf('    ipcMain.handle("send-chat-message",');
  const end = source.indexOf('    ipcMain.handle("get-skill-prompt",', start);
  assert.ok(start >= 0 && end > start, 'typed chat IPC must be registered');
  let handler;
  const calls = { inputs: [], history: 0, legacy: 0, errors: [] };
  const owner = {
    interviewCopilot,
    processWithLLM() { calls.legacy++; return Promise.resolve(); },
  };
  const context = vm.createContext({
    ipcMain: { handle(channel, callback) { assert.equal(channel, 'send-chat-message'); handler = callback; } },
    sessionManager: {
      addUserInput(text, kind) { calls.inputs.push({ text, kind }); },
      getOptimizedHistory() { calls.history++; return { recent: [] }; },
    },
    logger: { debug() {}, error(message, details) { calls.errors.push({ message, details }); } },
  });
  const register = vm.runInContext(`(function() { ${source.slice(start, end)} })`, context);
  register.call(owner);
  return { handler, calls };
}

test('typed chat rejects an unready copilot without storing input or dispatching Gemini', async () => {
  const { handler, calls } = chatHandler();
  const result = await handler({}, 'A question during startup');
  assert.equal(result.success, false);
  assert.match(result.error, /answer service is not ready/i);
  assert.match(result.error, /restart Core Temp Helper/);
  assert.equal(calls.inputs.length, 0);
  assert.equal(calls.history, 0);
  assert.equal(calls.legacy, 0);
});

test('initialized typed chat sends one manual question through the copilot', async () => {
  const manual = [];
  const answers = [];
  const question = { id: 'question-1' };
  const { handler, calls } = chatHandler({
    trigger: { manual(text) { manual.push(text); return question; } },
    answer(value) { answers.push(value); return Promise.resolve(); },
  });
  const result = await handler({}, 'Explain this example');
  assert.equal(result.success, true);
  assert.deepEqual(manual, ['Explain this example']);
  assert.deepEqual(answers, [question]);
  assert.deepEqual(calls.inputs, [{ text: 'Explain this example', kind: 'chat' }]);
  assert.equal(calls.history, 0);
  assert.equal(calls.legacy, 0);
});

test('typed chat preserves prep intent for initialized prep sessions', async () => {
  const question = { id: 'prep-question' };
  const { handler } = chatHandler({
    sessionPrep: { mode: 'prep' },
    trigger: { manual() { return question; } },
    answer(value) { assert.equal(value, question); return Promise.resolve(); },
  });
  assert.equal((await handler({}, 'Practice a question')).success, true);
  assert.equal(question.intent, 'prep');
});

test('typed chat still rejects session transitions before changing memory', async () => {
  let dispatched = 0;
  const { handler, calls } = chatHandler({
    sessionTransition: true,
    trigger: { manual() { dispatched++; } },
  });
  const result = await handler({}, 'Question while opening a session');
  assert.equal(result.success, false);
  assert.match(result.error, /session is opening/);
  assert.equal(calls.inputs.length, 0);
  assert.equal(dispatched, 0);
  assert.equal(calls.legacy, 0);
});

test('typed chat preserves message limits without changing memory', async () => {
  const { handler, calls } = chatHandler({});
  for (const text of [null, 'x'.repeat(24001)]) {
    const result = await handler({}, text);
    assert.equal(result.success, false);
    assert.match(result.error, /24,000 characters/);
  }
  assert.equal(calls.inputs.length, 0);
  assert.equal(calls.legacy, 0);
});
