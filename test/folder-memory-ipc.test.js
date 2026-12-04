'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function folderHandler(listMemoryFolders) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf("    ipcMain.handle('list-memory-folders',");
  const end = source.indexOf("    ipcMain.handle('prepare-project',", start);
  assert.ok(start >= 0 && end > start, 'protected folder IPC must be registered');
  let handler;
  const owner = { isShortcutEditorSender: sender => sender === 'settings' };
  const context = vm.createContext({
    ipcMain: { handle(channel, callback) { assert.equal(channel, 'list-memory-folders'); handler = callback; } },
    listMemoryFolders,
  });
  const register = vm.runInContext(`(function() { ${source.slice(start, end)} })`, context);
  register.call(owner);
  return handler;
}

test('folder browser rejects non-settings senders without inspecting filesystem', async () => {
  let calls = 0;
  const handler = folderHandler(async () => { calls++; return {}; });
  const result = await handler({ sender: 'chat' }, { path: 'C:\\private' });
  assert.equal(result.success, false);
  assert.equal(calls, 0);
});

test('folder browser exposes only explicit bounded directory listing in settings', async () => {
  const input = { path: 'D:\\notes' };
  const handler = folderHandler(async requested => {
    assert.equal(requested, input);
    return { path: 'D:\\notes', parent: 'D:\\', roots: [], directories: [{ name: 'Work', path: 'D:\\notes\\Work' }], truncated: false };
  });
  const result = await handler({ sender: 'settings' }, input);
  assert.equal(result.success, true);
  assert.equal(result.directories[0].name, 'Work');
  assert.equal(result.path, 'D:\\notes');
});

test('folder browser returns actionable errors without escaping IPC', async () => {
  const handler = folderHandler(async () => { throw new Error('The folder is unavailable.'); });
  const result = await handler({ sender: 'settings' });
  assert.equal(result.success, false);
  assert.equal(result.error, 'The folder is unavailable.');
});

test('folder browser uses only its narrow preload invoke method', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  const match = source.match(/listMemoryFolders:\s*(input\s*=>\s*ipcRenderer\.invoke\('list-memory-folders',\s*input\))/);
  assert.ok(match, 'preload must expose the narrow method');
  let called;
  const invoke = vm.runInNewContext(`(${match[1]})`, {
    ipcRenderer: { invoke(channel, input) { called = { channel, input }; return Promise.resolve({ success: true }); } },
  });
  const input = { path: 'D:\\notes' };
  invoke(input);
  assert.equal(called.channel, 'list-memory-folders');
  assert.equal(called.input, input);
});
