'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { fork } = require('node:child_process');

const MAX_RESUME_BYTES = 10 * 1024 * 1024;
const MAX_RESUME_CHARS = 30000;
const EXTENSIONS = new Set(['.pdf', '.docx', '.txt', '.md']);

const parsers = new Set();
function stopResumeParsers() { for (const parser of parsers) parser.kill(); }

function parseResume(data, extension, { timeoutMs = 15000, forkImpl = fork } = {}) {
  return new Promise((resolve, reject) => {
    // A separate branded process contains native PDF/parser crashes and OOMs.
    const child = forkImpl(path.join(__dirname, 'resume-parse.child.js'), [], {
      execPath: process.execPath, execArgv: ['--max-old-space-size=256'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'advanced',
    });
    parsers.add(child);
    child.stdout.resume(); child.stderr.resume();
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) child.kill();
      if (error) reject(error); else resolve(result);
    };
    const timer = setTimeout(() => finish(new Error('Reading the resume took too long. Try a simpler or smaller file.')), timeoutMs);
    child.on('message', result => finish(result?.success ? null : new Error(result?.error || 'The resume reader did not return usable text.'), result));
    child.on('error', () => finish(new Error('The resume reader could not start. Try again.')));
    child.on('exit', () => {
      parsers.delete(child);
      if (!settled) finish(new Error('The resume reader stopped unexpectedly. Your app and previous resume are still available. Try a different PDF or DOCX copy.'));
    });
    child.send({ data, extension }, error => { if (error) finish(new Error('The resume could not be sent to the reader. Try again.')); });
  });
}

function normalizeResumeText(value) {
  return String(value || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n').trim();
}

class ResumeContextService extends EventEmitter {
  constructor({ filePath, parse = parseResume }) {
    super();
    this.filePath = filePath;
    this.parse = parse;
    this.queue = Promise.resolve();
    this.selection = undefined;
    this.warning = '';
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (saved.version !== 1 || (saved.selection !== null &&
        (!saved.selection || typeof saved.selection.sourcePath !== 'string' || !path.isAbsolute(saved.selection.sourcePath) ||
          typeof saved.selection.text !== 'string' || !saved.selection.text.trim() || saved.selection.text.length > MAX_RESUME_CHARS))) {
        throw new Error('Invalid resume settings');
      }
      this.selection = saved.selection;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.selection = null;
        this.warning = 'The saved resume could not be loaded. Add your resume again.';
      }
    }
  }

  status() {
    const current = this.selection;
    return { configured: this.selection !== undefined, ready: Boolean(current),
      sourcePath: current?.sourcePath || '', fileName: current ? path.basename(current.sourcePath) : '',
      characters: current?.text.length || 0, words: current ? current.text.split(/\s+/).length : 0,
      pages: current?.pages || null, updatedAt: current?.updatedAt || null, warning: this.warning };
  }

  notify() { this.emit('changed', this.status()); }

  run(operation) {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  async persist(selection) {
    await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.tmp`;
    try {
      await fs.promises.writeFile(temporary, JSON.stringify({ version: 1, selection }), { encoding: 'utf8', mode: 0o600 });
      await fs.promises.rename(temporary, this.filePath);
    } catch (error) {
      await fs.promises.unlink(temporary).catch(() => {});
      throw new Error('The resume selection could not be saved. Check available space and try again.');
    }
    this.selection = selection;
    this.warning = '';
    this.notify();
  }

  async readSource(rawPath) {
    const sourcePath = typeof rawPath === 'string' ? rawPath.trim().replace(/^"(.*)"$/, '$1') : '';
    if (!sourcePath || sourcePath.length > 4096 || !path.isAbsolute(sourcePath)) throw new Error('Paste the full path to a resume file.');
    const extension = path.extname(sourcePath).toLowerCase();
    if (!EXTENSIONS.has(extension)) throw new Error('Choose a PDF, DOCX, TXT, or Markdown resume.');
    let handle;
    let buffer;
    let stat;
    try {
      handle = await fs.promises.open(sourcePath, 'r');
      stat = await handle.stat();
      if (!stat.isFile()) throw new Error('Choose a resume file, not a folder.');
      if (stat.size > MAX_RESUME_BYTES) throw new Error('Choose a resume smaller than 10 MB.');
      buffer = await handle.readFile();
      if (buffer.length > MAX_RESUME_BYTES) throw new Error('Choose a resume smaller than 10 MB.');
    } catch (error) {
      if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw new Error('The resume file is unavailable. Check its path and access permissions.');
      throw error;
    } finally { await handle?.close(); }
    const result = await this.parse(buffer, extension);
    const text = normalizeResumeText(result.text);
    if (!text) throw new Error('No readable text was found. Use a text-based PDF, DOCX, TXT, or Markdown resume.');
    if (text.length > MAX_RESUME_CHARS) throw new Error('The resume has too much text. Choose a version with at most 30,000 characters.');
    return { sourcePath: path.resolve(sourcePath), text, pages: result.pages || null,
      size: stat.size, modifiedAt: stat.mtimeMs, updatedAt: new Date().toISOString() };
  }

  select(sourcePath) {
    return this.run(async () => { await this.persist(await this.readSource(sourcePath)); return this.status(); });
  }

  refresh() {
    return this.run(async () => {
      if (this.selection) await this.persist(await this.readSource(this.selection.sourcePath));
      return this.status();
    });
  }

  clear() { return this.run(async () => { await this.persist(null); return this.status(); }); }

  getContext() {
    return this.run(async () => {
      if (this.selection) {
        try {
          const stat = await fs.promises.stat(this.selection.sourcePath);
          if (stat.mtimeMs !== this.selection.modifiedAt || stat.size !== this.selection.size) {
            await this.persist(await this.readSource(this.selection.sourcePath));
          } else if (this.warning) { this.warning = ''; this.notify(); }
        } catch (_) {
          const warning = 'Using the saved resume copy because the original file could not be refreshed. Check its path or choose Refresh.';
          if (this.warning !== warning) { this.warning = warning; this.notify(); }
        }
      }
      // An explicit Remove must not restore an older manually configured resume.
      return this.selection === undefined ? undefined : this.selection?.text || '';
    });
  }

  preview() { return this.selection?.text || ''; }
}

module.exports = { ResumeContextService, parseResume, stopResumeParsers, normalizeResumeText, MAX_RESUME_BYTES, MAX_RESUME_CHARS };
