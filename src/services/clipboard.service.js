'use strict';

const { fileURLToPath } = require('node:url');

function pathsFromUriList(value, platform = process.platform) {
  const paths = [];
  for (const line of String(value).split(/\r\n|\n|\r/)) {
    const uri = line.trim();
    if (!uri || uri.startsWith('#')) continue;
    try {
      const url = new URL(uri);
      if (url.protocol !== 'file:') continue;
      paths.push(fileURLToPath(url, { windows: platform === 'win32' }));
    } catch (_) { /* Ignore malformed or non-file clipboard references. */ }
  }
  return paths;
}

async function readClipboardText(clipboard, { platform = process.platform } = {}) {
  try {
    // Electron 44 returns a Promise; await also supports older synchronous APIs.
    // Only resolved, serializable values may cross the renderer IPC boundary.
    const text = await clipboard.readText();
    if (typeof text === 'string' && text.length) return { success: true, text, kind: 'text' };

    // Explorer copies files as CF_HDROP. Electron 44 exposes it as a URI list;
    // convert references to paths without reading or opening any file contents.
    if (typeof clipboard.read === 'function') {
      const items = await clipboard.read();
      const paths = [];
      for (const item of Array.isArray(items) ? items : []) {
        if (!item.types?.includes('text/uri-list')) continue;
        const payload = await item.getType('text/uri-list');
        const list = typeof payload === 'string' ? payload : await payload.text();
        paths.push(...pathsFromUriList(list, platform));
      }
      if (paths.length) return { success: true, text: paths.join('\n'), kind: 'files', paths };
    }
    return { success: false, error: 'The clipboard has no text or file paths. Copy some text or a file, then paste again.' };
  } catch (_) {
    // Clipboard exceptions may include the copied content; do not log or expose it.
    return { success: false, error: 'The clipboard could not be read. Copy the text or file again and retry Paste.' };
  }
}

async function writeClipboardText(clipboard, value) {
  try {
    await clipboard.writeText(String(value ?? ''));
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { pathsFromUriList, readClipboardText, writeClipboardText };
