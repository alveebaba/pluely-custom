'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const CodeExplanationLinks = require('../src/renderer/code-explanation-links');

const html = fs.readFileSync(path.join(__dirname, '..', 'llm-response.html'), 'utf8');
const renderer = Array.from(html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g), m => m[1])
  .find(script => script.includes('function displayResponse(data)'));

function createOverlay(writeClipboard = async () => true) {
  const callbacks = {}, written = [], elements = new Map(), timers = new Map();
  let nextTimer = 0;
  function getElementById(id) {
    if (!elements.has(id)) {
      const classes = new Set();
      const listeners = {};
      elements.set(id, {
        hidden: id === 'copy-answer-btn', disabled: false, style: {}, textContent: '',
        classList: { add: name => classes.add(name), remove: name => classes.delete(name) },
        addEventListener: (name, handler) => { listeners[name] = handler; },
        click: () => listeners.click({ stopPropagation() {} }),
      });
    }
    return elements.get(id);
  }
  const context = vm.createContext({
    document: { readyState: 'loading', addEventListener() {}, getElementById },
    console: { log() {}, warn() {}, error() {} },
    setTimeout(fn) { timers.set(++nextTimer, fn); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    window: {
      addEventListener() {}, CodeExplanationLinks, ProjectSources: { render() {} },
      electronAPI: {
        onDisplayLlmResponse(fn) { callbacks.display = fn; },
        onShowLoading(fn) { callbacks.loading = fn; },
        onLlmError(fn) { callbacks.error = fn; },
        onTranscriptionLlmResponseStart(fn) { callbacks.start = fn; },
        onTranscriptionLlmResponseChunk(fn) { callbacks.chunk = fn; },
        onSessionCleared(fn) { callbacks.clear = fn; },
        onInterviewSessionActivated(fn) { callbacks.activate = fn; },
        async copyToClipboard(text) { written.push(text); return writeClipboard(text); },
      },
    },
  });
  vm.runInContext(renderer, context, { filename: 'llm-response.html' });
  const layouts = [];
  // The actual display dispatch chooses the layout; avoid emulating layout DOM.
  context.displayFullLayout = () => layouts.push('full');
  context.displaySplitLayout = () => layouts.push('split');
  context.setupScrolling = () => {};
  context.initLLMResponseWindow();
  const show = content => callbacks.display({ content });
  return { button: getElementById('copy-answer-btn'), callbacks, show, written, layouts, timers };
}

test('Copy answer writes all visible Markdown and every code block only on click', async () => {
  const { button, show, written, layouts } = createOverlay();
  const answer = '# Explanation\n\n```js\nconst value = 2;\n```\n\n~~~sh\necho done\n~~~\n\nFinal line.';
  assert.match(html, /<button id="copy-answer-btn"[^>]*hidden>Copy answer<\/button>/);
  assert.equal(button.hidden, true);
  show(`${answer}\n<!-- code-links: [] -->`);
  assert.deepEqual(layouts, ['split']);
  assert.equal(button.hidden, false);
  assert.deepEqual(written, []);
  await button.click();
  assert.deepEqual(written, [answer]);
  assert.equal(button.textContent, 'Copied');
  show('A plain-text reply.');
  assert.deepEqual(layouts, ['split', 'full']);
  assert.equal(button.textContent, 'Copy answer');
  await button.click();
  assert.equal(written.at(-1), 'A plain-text reply.');
});

test('overlay does not copy stale answers during streaming, errors, or session changes', async () => {
  const { button, callbacks, show, written } = createOverlay();
  const unavailableStates = [
    () => callbacks.start(null, { target: 'overlay', messageId: 'next' }),
    () => callbacks.loading(),
    () => callbacks.error(null, { target: 'overlay', error: 'Test error' }),
    () => callbacks.clear(),
    () => callbacks.activate(),
  ];
  for (const enterState of unavailableStates) {
    show('Completed reply');
    enterState();
    assert.equal(button.hidden, true);
    await button.click();
  }
  assert.deepEqual(written, []);
});

test('overlay reports a failed clipboard request and allows retry', async () => {
  let attempts = 0;
  const { button, show } = createOverlay(async () => {
    if (++attempts === 1) throw new Error('Test failure');
    return true;
  });
  show('Completed reply');
  await button.click();
  assert.equal(button.textContent, 'Copy failed');
  assert.equal(button.disabled, false);
  await button.click();
  assert.equal(button.textContent, 'Copied');
});

test('a previous clipboard result cannot overwrite the current answer button state', async () => {
  let settle;
  const { button, callbacks, show, written } = createOverlay(() => new Promise(resolve => { settle = resolve; }));
  show('Previous reply');
  const pending = button.click();
  assert.equal(button.disabled, true);
  callbacks.loading();
  show('New reply');
  settle(true);
  await pending;
  assert.deepEqual(written, ['Previous reply']);
  assert.equal(button.textContent, 'Copy answer');
  assert.equal(button.disabled, false);
});
