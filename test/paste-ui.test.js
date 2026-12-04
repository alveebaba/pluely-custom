'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { editChatDraft } = require('../src/renderer/chat-draft-editor');

function field(value = '', start = value.length, end = start, tagName = 'TEXTAREA') {
  return {
    value, selectionStart: start, selectionEnd: end, selectionDirection: 'none', tagName, maxLength: -1,
    classList: { toggle() {} }, addEventListener() {}, dispatchEvent() {},
    setSelectionRange(a, b, direction = 'none') { this.selectionStart = a; this.selectionEnd = b; this.selectionDirection = direction; },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function loadUI(fileName, className, api, elements = {}) {
  const window = { electronAPI: api, editChatDraft, addEventListener() {} };
  const context = vm.createContext({
    window, document: { addEventListener() {}, getElementById(id) { return elements[id]; } },
    ResizeObserver: class { observe() {} }, MutationObserver: class { observe() {} }, Event,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/ui', fileName), 'utf8') + `\nglobalThis.UI = ${className};`, context);
  return context.UI;
}

function projectUI(api, input) {
  const UI = loadUI('project-typing.js', 'ProjectFieldTyping', api);
  const ui = Object.create(UI.prototype);
  Object.assign(ui, { field: input, active: true, version: 1, contentEpoch: 0, histories: new WeakMap(), region: () => ({ left: 0 }) });
  return ui;
}

test('chat queues typing behind an asynchronous clipboard paste', async () => {
  const clipboard = deferred();
  let emitInput;
  const input = field('x');
  const api = {
    onChatTypingState() {}, onChatTypingInput(callback) { emitInput = callback; },
    readClipboardText: () => clipboard.promise,
  };
  const UI = loadUI('chat-typing.js', 'ChatTypingUI', api, {
    messageInput: input, chatTypingStatus: {}, sendButton: field(), chatPasteButton: field(),
  });
  const ui = new UI();
  ui.active = true; ui.desired = true;
  emitInput({ owner: 'chat-draft', key: 'Paste' });
  emitInput({ owner: 'chat-draft', text: 'B' });
  await Promise.resolve();
  assert.equal(input.value, 'x');
  clipboard.resolve({ success: true, text: 'A' });
  await ui.inputQueue;
  assert.equal(input.value, 'xAB');
  assert.equal(input.selectionStart, 3);
});

test('chat paste cannot overwrite a newer draft', async () => {
  const clipboard = deferred();
  const UI = loadUI('chat-typing.js', 'ChatTypingUI', { readClipboardText: () => clipboard.promise });
  const ui = Object.create(UI.prototype);
  Object.assign(ui, { input: field('old', 0, 3), requestVersion: 1, status: {}, history: [], redo: [] });
  const paste = ui.paste();
  ui.input.value = 'new draft';
  clipboard.resolve({ success: true, text: 'clipboard' });
  await paste;
  assert.equal(ui.input.value, 'new draft');
});

test('project Paste button retains selection and survives native typing stop acknowledgement', async () => {
  const clipboard = deferred(), input = field('before OLD after', 7, 10);
  const ui = projectUI({ readClipboardText: () => clipboard.promise }, input);
  const paste = ui.paste(input);
  ui.version++; ui.active = false;
  clipboard.resolve({ success: true, text: 'NEW' });
  await paste;
  assert.equal(input.value, 'before NEW after');
  assert.equal(input.selectionStart, 10);
});

test('native project paste is discarded when its typing session ends', async () => {
  const clipboard = deferred(), input = field('keep');
  const ui = projectUI({ readClipboardText: () => clipboard.promise }, input);
  const paste = ui.paste(input, { requireActive: true });
  ui.version++; ui.active = false;
  clipboard.resolve({ success: true, text: 'late' });
  await paste;
  assert.equal(input.value, 'keep');
});

test('single-line fields reject multiple copied file paths', async () => {
  const input = field('', 0, 0, 'INPUT');
  const ui = projectUI({ readClipboardText: async () => ({ success: true, text: 'C:\\a\nC:\\b', kind: 'files', paths: ['C:\\a', 'C:\\b'] }) }, input);
  await assert.rejects(ui.paste(input), /one file or folder path/);
  assert.equal(input.value, '');
});

test('pasting at maxlength preserves unselected suffix text', async () => {
  const input = field('abcXYZ', 3, 3);
  input.maxLength = 8;
  const ui = projectUI({ readClipboardText: async () => ({ success: true, text: '12345' }) }, input);
  await ui.paste(input);
  assert.equal(input.value, 'abc12XYZ');
  assert.equal(input.selectionStart, 5);
});

test('resume Paste path sends a quoted Windows path through existing file validation', async () => {
  let selected;
  const sourcePath = '"C:\\Users\\Example\\My Resume.pdf"';
  const UI = loadUI('resume-settings.js', 'ResumeSettings', {
    readClipboardText: async () => ({ success: true, text: sourcePath }),
    selectResumeFile: async value => { selected = value; return { success: true }; },
  });
  const ui = Object.create(UI.prototype);
  ui.update = operation => operation();
  await ui.pastePath();
  assert.equal(selected, sourcePath);
});

test('resume Paste path refuses multiple files without selecting any file', async () => {
  let selected = false;
  const UI = loadUI('resume-settings.js', 'ResumeSettings', {
    readClipboardText: async () => ({ success: true, text: 'C:\\a.pdf\nC:\\b.pdf', kind: 'files', paths: ['C:\\a.pdf', 'C:\\b.pdf'] }),
    selectResumeFile: async () => { selected = true; },
  });
  const ui = Object.create(UI.prototype);
  ui.update = operation => operation();
  await assert.rejects(ui.pastePath(), /one resume file/);
  assert.equal(selected, false);
});
