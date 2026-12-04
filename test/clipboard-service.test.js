'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pathsFromUriList, readClipboardText, writeClipboardText } = require('../src/services/clipboard.service');

test('Electron 44 async text reads return serializable text with formatting preserved', async () => {
  const text = '  Explain this:\r\nC:\\My Files\\résumé.docx\r\n  return value;';
  const result = await readClipboardText({ readText: async () => text });
  assert.deepEqual(structuredClone(result), { success: true, text, kind: 'text' });
  assert.equal(result.text instanceof Promise, false);
});

test('plain text and Copy as path also work with older synchronous clipboard APIs', async () => {
  const text = '"D:\\Project Files\\source.js"';
  assert.equal((await readClipboardText({ readText: () => text })).text, text);
});

test('Explorer file references become Windows paths without opening the files', async () => {
  const clipboard = {
    readText: async () => '',
    read: async () => [{ types: ['text/uri-list'], getType: async () => new Blob([
      '# copied files\r\nfile:///D:/My%20Files/r%C3%A9sum%C3%A9.docx\r\nfile://server/share/data.csv\r\n',
    ]) }],
  };
  const result = await readClipboardText(clipboard, { platform: 'win32' });
  assert.deepEqual(result.paths, ['D:\\My Files\\résumé.docx', '\\\\server\\share\\data.csv']);
  assert.equal(result.text, result.paths.join('\n'));
  assert.equal(result.kind, 'files');
});

test('URI lists ignore comments, malformed references, and non-file URLs', () => {
  assert.deepEqual(pathsFromUriList('# comment\nhttps://example.com/\nfile:///D:/bad%ZZ\nfile:///D:/ok.txt', 'win32'), ['D:\\ok.txt']);
});

test('empty or non-text clipboard returns an actionable error instead of deleting selected text', async () => {
  const result = await readClipboardText({ readText: async () => '', read: async () => [{ types: ['image/png'] }] });
  assert.equal(result.success, false);
  assert.match(result.error, /no text or file paths/);
});

test('async clipboard failures are contained and do not disclose clipboard contents', async () => {
  const clipboard = {
    readText: async () => { throw new Error('sensitive clipboard content'); },
    writeText: async () => { throw new Error('sensitive clipboard content'); },
  };
  const result = await readClipboardText(clipboard);
  assert.equal(result.success, false);
  assert.equal(result.error.includes('sensitive'), false);
  assert.equal(await writeClipboardText(clipboard, 'test'), false);
});

test('copy does not report success until Electron completes the asynchronous write', async () => {
  let release;
  let settled = false;
  const clipboard = { writeText: value => { assert.equal(value, 'copied'); return new Promise(resolve => { release = resolve; }); } };
  const pending = writeClipboardText(clipboard, 'copied').then(result => { settled = true; return result; });
  await Promise.resolve();
  assert.equal(settled, false);
  release();
  assert.equal(await pending, true);
});
