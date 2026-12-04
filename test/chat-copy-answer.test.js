'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const CodeExplanationLinks = require('../src/renderer/code-explanation-links');
const html = fs.readFileSync(path.join(__dirname, '..', 'chat.html'), 'utf8');

function sourceBetween(start, end) {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing chat source: ${start}`);
  return html.slice(from, to);
}

class Element {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = []; this.listeners = {}; this.attributes = {}; this.style = {};
    this.className = ''; this.textContent = ''; this.disabled = false;
    this.classList = {
      add: name => { if (!this.className.split(/\s+/).includes(name)) this.className += ` ${name}`; },
      remove: name => { this.className = this.className.split(/\s+/).filter(value => value !== name).join(' '); },
    };
  }
  appendChild(child) { this.children.push(child); child.parentNode = this; return child; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); }
  querySelectorAll(selector) {
    const matches = node => selector.startsWith('.')
      ? node.className.split(/\s+/).includes(selector.slice(1))
      : node.tagName.toLowerCase() === selector;
    return this.children.flatMap(child => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  async click() { for (const callback of this.listeners.click || []) await callback({ stopPropagation() {} }); }
}

function chat({ stored = [], copy = async () => true } = {}) {
  const messages = new Element('div');
  const calls = { copies: [], saves: 0, finished: 0 };
  const window = {
    electronAPI: { copyToClipboard: async text => { calls.copies.push(text); return copy(text); } },
    CodeExplanationLinks,
    InterviewSafeHtml: { language: value => value },
    ProjectSources: { render() {} },
    ReviewDetails: { fold() {} },
    AnswerPresentation: { showInChat: () => true },
  };
  let finalized;
  const context = vm.createContext({
    window,
    document: { createElement: tag => new Element(tag), getElementById: () => null },
    chatMessages: messages, chatHistory: [], recentResponseHashes: new Set(), RECENT_HASH_LIMIT: 50,
    CHAT_HISTORY_KEY: 'fixture-only',
    localStorage: { getItem: () => JSON.stringify(stored) },
    saveHistory() { calls.saves++; },
    formatMarkdown: value => value,
    finishAnswer() { calls.finished++; }, hideThinkingIndicator() {},
    hashString: value => value,
    console: { warn() {}, error() {} },
    setTimeout() {},
    whysperAPI: { onTranscriptionLlmResponse(callback) { finalized = callback; } },
  });
  const functions = [
    sourceBetween('      function loadHistory()', '      let clearConfirmationDeadline'),
    sourceBetween('      function addMessage(', '      // Markdown formatter'),
    sourceBetween('      function extractCodeBlocks(', '      window.replaceInterviewConversation'),
    sourceBetween('      window.renderInterviewEntry =', '      window.showInterviewEmptyState'),
  ];
  vm.runInContext(functions.join('\n'), context);
  const eventStart = html.indexOf('        whysperAPI.onTranscriptionLlmResponse((event, data) => {');
  const eventEnd = html.indexOf('\n        });', eventStart) + '\n        });'.length;
  assert.ok(eventStart >= 0 && eventEnd > eventStart);
  vm.runInContext(html.slice(eventStart, eventEnd), context);
  return {
    context, messages, window, calls,
    render: (...args) => context.renderAssistantResponse(...args),
    finalize: data => finalized({}, data),
    buttons: () => messages.querySelectorAll('.answer-copy-button'),
    statuses: () => messages.querySelectorAll('.answer-copy-status'),
  };
}

test('chat copies the complete visible Markdown with every code fence only after a click', async () => {
  const ui = chat();
  const visible = '# Answer\n\nBefore **code**.\n\n```js\nconst x = 1;\n```\n\nBetween.\n\n~~~text\nsecond block\n~~~\n\nAfter.';
  const response = visible + '\n<!-- code-links: [{"step":1,"block":1,"start":"const x = 1;","end":"const x = 1;"}] -->';
  ui.render(response);
  assert.equal(ui.buttons().length, 1);
  assert.equal(ui.buttons()[0].textContent, 'Copy answer');
  assert.equal(ui.calls.copies.length, 0, 'rendering must never write the clipboard');
  await ui.buttons()[0].click();
  assert.deepEqual(ui.calls.copies, [visible]);
  assert.equal(ui.statuses()[0].textContent, 'Answer copied');
  assert.equal(ui.statuses()[0].attributes.role, 'status');
  assert.equal(ui.statuses()[0].attributes['aria-live'], 'polite');
  assert.ok(ui.context.chatHistory.every(item => !('answerCopyText' in item) && !('answerText' in item)), 'no duplicate full-answer persistence');
});

test('code-only replies get one whole-answer control in addition to snippet copy buttons', async () => {
  const ui = chat();
  const response = '```python\nprint("one")\n```\n\n```sh\necho two\n```';
  ui.render(response);
  assert.equal(ui.buttons().length, 1);
  assert.equal(ui.messages.querySelectorAll('.copy-btn').length, 2);
  assert.equal(ui.messages.children[0].querySelectorAll('.answer-copy-button').length, 1);
  await ui.buttons()[0].click();
  assert.equal(ui.calls.copies[0], response);
});

test('copy failure is visible and retryable without exposing the thrown error', async () => {
  let attempt = 0;
  const ui = chat({ copy: async () => { attempt++; if (attempt === 1) return false; if (attempt === 2) throw new Error('private diagnostic detail'); return true; } });
  ui.render('A complete prose answer.');
  const button = ui.buttons()[0], status = ui.statuses()[0];
  for (let i = 0; i < 2; i++) {
    await button.click();
    assert.match(status.textContent, /Could not copy/);
    assert.doesNotMatch(status.textContent, /private diagnostic detail/);
    assert.equal(button.disabled, false);
  }
  await button.click();
  assert.equal(status.textContent, 'Answer copied');
  assert.ok(!status.className.includes('is-error'));
});

test('pending copies prevent duplicate writes and release the button when complete', async () => {
  let resolve;
  const ui = chat({ copy: () => new Promise(done => { resolve = done; }) });
  ui.render('One answer.');
  const button = ui.buttons()[0];
  const pending = button.click();
  assert.equal(button.disabled, true);
  await button.click();
  assert.equal(ui.calls.copies.length, 1);
  resolve(true);
  await pending;
  assert.equal(button.disabled, false);
});

test('restored interview replies retain whole-answer copying without a persistence change', async () => {
  const ui = chat();
  const text = 'Saved answer.\n\n```sql\nSELECT 1;\n```\n\nFinal note.';
  ui.window.renderInterviewEntry({ source: 'Assistant', text, timestamp: '2026-11-12T12:00:00Z' });
  assert.equal(ui.buttons().length, 1);
  await ui.buttons()[0].click();
  assert.equal(ui.calls.copies[0], text);
  assert.equal(ui.calls.saves, 0);
  assert.equal(ui.context.chatHistory.length, 0);
});

test('finalized streamed replies receive the full-answer copy control', async () => {
  const ui = chat();
  const text = 'Final streamed answer.\n\n```js\nconsole.log("ready");\n```';
  ui.finalize({ response: text });
  assert.equal(ui.calls.finished, 1);
  assert.equal(ui.buttons().length, 1);
  await ui.buttons()[0].click();
  assert.equal(ui.calls.copies[0], text);
});

test('legacy split-only local history never advertises partial text as a whole answer', () => {
  const ui = chat({ stored: [
    { kind: 'message', type: 'assistant', text: 'Previously split prose.' },
    { kind: 'snippet', language: 'js', code: 'oldCode();' },
  ] });
  ui.context.loadHistory();
  assert.equal(ui.buttons().length, 0);
  assert.equal(ui.messages.querySelectorAll('.copy-btn').length, 1);
  assert.equal(ui.calls.saves, 0);
  assert.equal(ui.calls.copies.length, 0);
});

test('review-format replies copy all visible sections and fenced code', async () => {
  const ui = chat();
  const text = '# What it does\nDescription.\n# What I\'d change\nFix it.\n```js\nfixed();\n```\n# Checks\nTest it.\n# Technical details\nDetails.';
  assert.equal(CodeExplanationLinks.isReviewResponse(text), true);
  ui.render(text);
  assert.equal(ui.buttons().length, 1);
  await ui.buttons()[0].click();
  assert.equal(ui.calls.copies[0], text);
});
