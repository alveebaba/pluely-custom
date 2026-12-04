'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const archiver = require('archiver');
const ID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;
const IMAGE = /^[0-9a-f-]{36}\.png$/;
const SECRET_KEY = /^(?:authorization|cookie|set-cookie|(?:x[-_])?api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|password|client[_-]?secret|credentials|env|(?:openai|gemini|anthropic|azure|deepgram|github)[_-]?(?:api[_-]?)?(?:key|token))$/i;
function redact(value, seen = new WeakSet(), secrets = []) {
  if (typeof value === 'string') {
    let text = value
    .replace(/\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED JWT]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)\s*[:=]\s*)(["'])(.*?)\2/gi, '$1$2[REDACTED]$2')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)\s*[:=]\s*)(?!["'\s])[A-Za-z0-9_./+=!-]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:key|token|signature|sig|access_token)=)[^&\s"']+/gi, '$1[REDACTED]');
    for (const secret of secrets) text = text.split(secret).join('[REDACTED]');
    return text;
  }
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]'; seen.add(value);
  if (value instanceof Error) return redact({ name: value.name, message: value.message, stack: value.stack, code: value.code, details: value.details }, seen, secrets);
  if (Array.isArray(value)) return value.map(item => redact(item, seen, secrets));
  const result = {};
  for (const [key, item] of Object.entries(value)) result[key] = SECRET_KEY.test(key) ? '[REDACTED]' : redact(item, seen, secrets);
  return result;
}

class SessionDiagnostics {
  constructor({ directory, controller, store, runtime = () => ({}), maxJournalBytes = 32 * 1024 * 1024, maxImageBytes = 128 * 1024 * 1024 }) {
    this.directory = path.resolve(directory); this.controller = controller; this.store = store; this.runtime = runtime;
    this.maxJournalBytes = maxJournalBytes; this.maxImageBytes = maxImageBytes; this.pending = new Map(); this.previews = new Map(); this.warning = '';
    this.secrets = Object.entries(process.env).filter(([key, value]) => /api.*key|secret|token|password|authorization|speech_key/i.test(key) && value?.length > 8).map(([, value]) => value);
    this.startedAt = new Date().toISOString(); this.runId = randomUUID(); this.bind();
  }
  folder(id) { if (!ID.test(id || '')) throw new Error('Invalid diagnostic session.'); return path.join(this.directory, id); }
  record(id, type, data = {}) {
    if (!ID.test(id || '')) return;
    try {
      const folder = this.folder(id); fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, 'events.jsonl');
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      const clean = redact(data, new WeakSet(), this.secrets); let line = JSON.stringify({ timestamp: new Date().toISOString(), runId: this.runId, type, data: clean });
      if (Buffer.byteLength(line) > 1024 * 1024) line = JSON.stringify({ timestamp: new Date().toISOString(), type, truncated: true, dataPreview: line.slice(0, 300000) });
      if (size + Buffer.byteLength(line) > this.maxJournalBytes) { fs.writeFileSync(path.join(folder, 'limit-reached.txt'), 'Diagnostic event limit reached. Later events are omitted.'); return; }
      fs.appendFileSync(file, line + '\n', { mode: 0o600 });
    } catch (error) { this.warning = `Some diagnostics could not be saved (${error.code || 'write failed'}).`; }
  }
  bind() {
    const c = this.controller;
    c.on('conversation-entry', entry => { if (entry.source !== 'Assistant') this.record(entry.sessionId, entry.kind === 'transcript' ? 'transcript' : 'user-message', entry); });
    for (const type of ['answer-start', 'answer-cancelled']) c.on(type, question => this.record(question.sessionId, type, question));
    c.on('question-state', state => this.record(state.question?.sessionId, 'question-state', state));
    c.on('answer-context', context => this.record(context.question?.sessionId, 'selected-context', context));
    c.on('answer', result => { this.record(result.question?.sessionId, 'answer-completed', result); this.previews.delete(result.question?.jobId); });
    c.on('answer-delta', ({ question, delta }) => {
      let preview = this.previews.get(question.jobId);
      if (!preview) { preview = { text: '', at: Date.now() }; this.previews.set(question.jobId, preview); this.record(question.sessionId, 'first-answer-text', { jobId: question.jobId }); }
      preview.text = (preview.text + delta).slice(0, 100000);
    });
    for (const type of ['answer-cancelled', 'copilot-error']) c.on(type, event => {
      const question = event.question || event, preview = this.previews.get(question.jobId);
      if (preview) { this.record(question.sessionId, 'interrupted-preview', { jobId: question.jobId, text: preview.text }); this.previews.delete(question.jobId); }
      if (type === 'copilot-error') this.record(question.sessionId || c.sessionId, 'error', { jobId: question.jobId, error: event });
    });
    for (const type of ['status', 'listening', 'preflight', 'clear']) c.on(type, event => this.record(c.sessionId, type, event));
    c.trigger.on('decision', decision => this.record(c.sessionId, 'question-detection', decision));
    c.codex.on?.('diagnostic', event => this.record(event.sessionId || c.sessionId, `provider-${event.type}`, event));
  }
  capture(screenshot, question) {
    const id = question.sessionId; if (!ID.test(id || '')) return Promise.resolve();
    const operation = (async () => {
      try {
        const folder = path.join(this.folder(id), 'screenshots'); await fs.promises.mkdir(folder, { recursive: true });
        const source = screenshot.path || screenshot.imagePath, stat = await fs.promises.stat(source);
        const files = await fs.promises.readdir(folder); let total = 0;
        for (const name of files.filter(name => IMAGE.test(name))) total += (await fs.promises.lstat(path.join(folder, name))).size;
        if (stat.size > 16 * 1024 * 1024 || total + stat.size > this.maxImageBytes) { this.record(id, 'screenshot-omitted', { jobId: question.jobId, reason: 'Local diagnostic image limit reached' }); return; }
        const name = randomUUID() + '.png', destination = path.join(folder, name);
        await fs.promises.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
        const hash = createHash('sha256').update(await fs.promises.readFile(destination)).digest('hex');
        this.record(id, 'screenshot', { jobId: question.jobId, file: 'screenshots/' + name, bytes: stat.size, sha256: hash, capture: screenshot.diagnostics || {} });
      } catch (error) { this.record(id, 'screenshot-omitted', { jobId: question.jobId, reason: error.code || error.message }); }
    })();
    const pending = this.pending.get(id) || new Set(); pending.add(operation); this.pending.set(id, pending);
    operation.finally(() => { pending.delete(operation); if (!pending.size) this.pending.delete(id); });
    return operation;
  }
  async remove(id) {
    await Promise.allSettled([...(this.pending.get(id) || [])]);
    const folder = this.folder(id);
    if (!folder.startsWith(this.directory + path.sep)) throw new Error('Invalid diagnostic path.');
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
  async export(id, { includeImages = true, outputDirectory } = {}) {
    const folder = this.folder(id);
    await Promise.allSettled([...(this.pending.get(id) || [])]);
    const doc = this.store.active?.id === id ? this.store.active : this.store.read(id);
    const session = redact(JSON.parse(JSON.stringify(doc)), new WeakSet(), this.secrets);
    const file = path.join(folder, 'events.jsonl');
    const events = [];
    if (fs.existsSync(file)) {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { events.push(redact(JSON.parse(line), new WeakSet(), this.secrets)); } catch (_) { events.push({ type: 'unreadable-event', note: 'A partial or damaged event was omitted.' }); }
      }
    }
    const files = [];
    if (includeImages) {
      const screenshots = path.join(folder, 'screenshots');
      for (const name of fs.existsSync(screenshots) ? fs.readdirSync(screenshots) : []) {
        if (!IMAGE.test(name)) continue;
        const image = path.join(screenshots, name), stat = fs.lstatSync(image);
        if (stat.isFile() && !stat.isSymbolicLink()) files.push({ name: 'screenshots/' + name, path: image });
      }
    }
    const report = {
      formatVersion: 1, exportedAt: new Date().toISOString(), sessionId: id,
      app: redact(this.runtime(), new WeakSet(), this.secrets), session, events,
      notes: [
        'Contains this session conversation, supplied background, request prompts, selected context, visible answers, request decisions and errors recorded by this version.',
        'Events and screenshots from older versions cannot be reconstructed. Existing saved conversation is included.',
        'Credentials, authentication files, environment variables and unrelated filesystem contents are excluded. Known credential patterns are redacted from text. Screenshots are unchanged images and can contain personal data.',
        'Provider records contain visible outputs and tool activity, not private internal reasoning. No raw audio recordings are included.',
        'Context in old diagnostic events can remain after Clear chat. Delete session removes its local diagnostic records. Previously exported ZIPs remain independent copies.',
      ],
      screenshotsIncluded: includeImages, screenshotFiles: files.map(entry => entry.name),
      diagnosticsStartedAt: events[0]?.timestamp || null, eventLimitReached: fs.existsSync(path.join(folder, 'limit-reached.txt')), warning: this.warning,
      limits: { eventBytesPerSession: this.maxJournalBytes, screenshotBytesPerSession: this.maxImageBytes },
    };
    await fs.promises.mkdir(outputDirectory, { recursive: true });
    const output = path.join(outputDirectory, `Core-Temp-Helper-session-${id.slice(0, 8)}-${Date.now()}-${randomUUID().slice(0, 8)}.zip`);
    await new Promise((resolve, reject) => {
      const target = fs.createWriteStream(output, { flags: 'wx', mode: 0o600 });
      const zip = archiver('zip', { zlib: { level: 6 } }); let opened = false, failed = false;
      target.once('open', () => { opened = true; });
      const fail = error => { if (failed) return; failed = true; zip.abort(); target.destroy(); if (opened) target.once('close', () => { try { fs.unlinkSync(output); } catch (_) {} }); reject(error); };
      zip.on('error', fail); zip.on('warning', fail); target.on('error', fail);
      target.once('close', () => { if (!failed) resolve(); }); zip.pipe(target);
      zip.append(JSON.stringify(report, null, 2), { name: 'session-diagnostics.json' });
      zip.append('# Core Temp Helper session diagnostics\n\nOpen session-diagnostics.json for the timeline, model inputs, responses, settings and errors. Referenced analyzed images are under screenshots/.\n\nThe export contains conversation and background data and may contain personal information in images. It is saved locally; nothing is uploaded automatically.\n', { name: 'README.md' });
      for (const entry of files) zip.file(entry.path, { name: entry.name });
      zip.finalize().catch(fail);
    });
    return { path: output, bytes: fs.statSync(output).size, events: events.length, screenshots: files.length };
  }
}
module.exports = { SessionDiagnostics, redact };
