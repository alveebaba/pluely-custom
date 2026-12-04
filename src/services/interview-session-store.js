'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');

const ID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_BYTES = 32 * 1024 * 1024;
const clean = (value, max) => String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').slice(0, max).trim();
function prep(input = {}) {
  return { title: clean(input.title, 120), company: clean(input.company, 150), role: clean(input.role, 150),
    interviewDate: clean(input.interviewDate, 80), jobDescription: clean(input.jobDescription, 24000), notes: clean(input.notes, 24000) };
}
function titleOf(session) { return session.title || [session.company, session.role].filter(Boolean).join(' · ') || 'New interview'; }

class InterviewSessionStore {
  constructor(directory) {
    this.directory = path.resolve(directory); this.sources = path.join(this.directory, 'sources');
    fs.mkdirSync(this.sources, { recursive: true });
    this.meta = new Map(); this.warning = '';
    this.preferences = { activeId: null, legacyImported: false };
    try { this.preferences = { ...this.preferences, ...JSON.parse(fs.readFileSync(path.join(this.directory, 'state.json'), 'utf8')) }; }
    catch (error) { if (error.code !== 'ENOENT') this.warning = 'Session selection could not be restored. Your saved interviews are still available.'; }
    for (const name of fs.readdirSync(this.directory)) {
      if (!name.endsWith('.json') || !ID.test(name.slice(0, -5))) continue;
      try { const doc = this.read(name.slice(0, -5)); this.meta.set(doc.id, this.summary(doc)); }
      catch (_) { this.warning = 'A saved interview could not be read. Its file has been kept.'; }
    }
    this.active = this.meta.has(this.preferences.activeId) ? this.read(this.preferences.activeId) : null;
  }
  file(id) { if (!ID.test(id || '')) throw new Error('Invalid interview session.'); return path.join(this.directory, `${id}.json`); }
  read(id) {
    const file = this.file(id); if (fs.statSync(file).size > MAX_BYTES) throw new Error('This interview is too large to open.');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (doc.version !== 1 || doc.id !== id || !Array.isArray(doc.messages) || doc.messages.some(message => !message || typeof message.text !== 'string') ||
      !Number.isFinite(Date.parse(doc.updatedAt)) || typeof doc.updatedAt !== 'string' || !doc.background || !Array.isArray(doc.background.projects)) throw new Error('Saved interview data is unavailable.');
    return doc;
  }
  atomic(file, value) {
    const text = JSON.stringify(value); if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('This session has reached its storage limit. Create a new interview to continue.');
    const temporary = file + '.tmp';
    try { fs.writeFileSync(temporary, text, { mode: 0o600 }); fs.renameSync(temporary, file); }
    catch (error) { try { fs.unlinkSync(temporary); } catch (_) {} throw new Error(`Could not save this interview. Check available disk space. (${error.code || 'write failed'})`); }
  }
  write(doc) {
    this.atomic(this.file(doc.id), doc); this.meta.set(doc.id, this.summary(doc));
    if (this.active?.id === doc.id) this.active = doc;
    return doc;
  }
  summary(doc) {
    return { id: doc.id, revision: doc.revision || 0, title: titleOf(doc), company: doc.company, role: doc.role, interviewDate: doc.interviewDate,
      status: doc.status, mode: doc.mode || 'prep', archived: Boolean(doc.archived), createdAt: doc.createdAt, updatedAt: doc.updatedAt,
      messageCount: doc.messages.length, preview: clean(doc.messages.at(-1)?.text, 120),
      searchText: clean([doc.company, doc.role, doc.jobDescription, doc.notes, doc.chatBackground].filter(Boolean).join(' '), 3000) };
  }
  list() { return [...this.meta.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }
  view(doc = this.active) {
    if (!doc) return null;
    return { ...this.summary(doc), customTitle: doc.title, jobDescription: doc.jobDescription, notes: doc.notes, draft: doc.draft || '', chatBackground: doc.chatBackground || '',
      resumeName: doc.background.resumeName, useResume: doc.background.useResume,
      projects: doc.background.projects.map(({ id, name, revision }) => ({ id, name, revision })),
      messages: doc.messages.slice(-500), historyOffset: Math.max(0, doc.messages.length - 500),
      contextSavedAt: doc.background.savedAt };
  }
  create(input, background) {
    if (this.meta.size >= 1000) throw new Error('The history contains 1,000 sessions. Remove an old session before creating another.');
    const now = new Date().toISOString();
    return this.write({ version: 1, revision: 0, id: randomUUID(), ...prep(input), createdAt: now, updatedAt: now,
      status: 'prepared', mode: 'prep', archived: false, background, chatBackground: '', messages: [], draft: '', lastScreenContext: null });
  }
  activate(id) {
    const doc = this.read(id);
    this.atomic(path.join(this.directory, 'state.json'), { ...this.preferences, activeId: id });
    this.preferences.activeId = id; this.active = doc; return doc;
  }
  update(id, patch) {
    const old = this.active?.id === id ? this.active : this.read(id);
    const doc = { ...old, ...prep({ ...old, ...patch }), revision: (old.revision || 0) + 1, updatedAt: new Date().toISOString() };
    for (const key of ['background', 'draft', 'lastScreenContext', 'messages', 'chatBackground']) if (Object.hasOwn(patch, key)) doc[key] = patch[key];
    if (['prep', 'interview'].includes(patch.mode)) doc.mode = patch.mode;
    if (['prepared', 'active', 'finished'].includes(patch.status)) doc.status = patch.status;
    if (typeof patch.archived === 'boolean') doc.archived = patch.archived;
    return this.write(doc);
  }
  append(id, entry) {
    const old = this.active?.id === id ? this.active : this.read(id);
    const text = clean(entry.text, 100000); if (!text) return old;
    const message = { id: randomUUID(), source: ['You', 'Interviewer', 'Assistant', 'System'].includes(entry.source) ? entry.source : 'System',
      kind: entry.kind || 'message', text, timestamp: entry.timestamp || new Date().toISOString(), metadata: entry.metadata || null };
    const patch = { messages: [...old.messages, message], status: message.source === 'System' ? old.status : 'active', archived: message.source === 'System' ? old.archived : false };
    if (message.source === 'You' && message.kind === 'message' && (old.mode || 'prep') === 'prep') {
      const combined = [old.chatBackground, `Candidate shared in prep chat:\n${text}`].filter(Boolean).join('\n\n');
      patch.chatBackground = combined.length > 30000 ? combined.slice(0, 15000) + '\n[Additional prep discussion is in the conversation history.]\n' + combined.slice(-14500) : combined;
      if (!old.title && !old.company && !old.role && text.length > 12) patch.title = clean(text.split(/\r?\n/).find(line => line.trim()) || text, 65);
    }
    return this.update(id, patch);
  }
  older(id, before) {
    const doc = this.active?.id === id ? this.active : this.read(id);
    const end = Math.max(0, Math.min(doc.messages.length, Math.floor(Number(before) || 0))), start = Math.max(0, end - 500);
    return { id, messages: doc.messages.slice(start, end), historyOffset: start };
  }
  clear(id) { return this.update(id, { messages: [], draft: '', lastScreenContext: null, chatBackground: '' }); }
  importLegacy(entries) {
    if (this.preferences.legacyImported) return null;
    let imported = null;
    if (Array.isArray(entries) && entries.length) {
      imported = this.create({ title: 'Previous chat' }, { useResume: false, resume: null, resumeName: '', projects: [], savedAt: new Date().toISOString() });
      const messages = entries.slice(-500).filter(entry => entry && (typeof entry.text === 'string' || (entry.kind === 'snippet' && typeof entry.code === 'string'))).map(entry => {
        const snippet = entry.kind === 'snippet';
        const prefix = entry.type === 'transcription' ? String(entry.text).match(/^(You|Interviewer):\s*/) : null;
        return { id: randomUUID(), source: snippet || entry.type === 'assistant' ? 'Assistant' : prefix ? prefix[1] : entry.type === 'user' ? 'You' : entry.type === 'transcription' ? 'Interviewer' : 'System',
          kind: 'legacy', text: snippet ? '```' + (/^[a-z0-9#+.-]{1,32}$/i.test(entry.language || '') ? entry.language : 'text') + '\n' + clean(entry.code, 49000) + '\n```' : clean(prefix ? entry.text.slice(prefix[0].length) : entry.text, 50000), timestamp: imported.createdAt, metadata: null };
      });
      imported = this.update(imported.id, { messages, status: 'finished' });
    }
    this.preferences.legacyImported = true;
    this.atomic(path.join(this.directory, 'state.json'), this.preferences); return imported;
  }
  async snapshotBackground({ resume, resumeName = '', useResume = true, projects = [], profile = {} }) {
    const saved = [];
    for (const project of projects) {
      if (project.kind === 'github' && project.revision.visibility !== 'public') throw new Error(`Verify public access to ${project.name} in Settings first.`);
      const buffer = await fs.promises.readFile(project.snapshotPath);
      const hash = createHash('sha256').update(buffer).digest('hex'), file = path.join(this.sources, hash + '.json');
      // An immutable copy is shared by sessions using this exact revision.
      if (!fs.existsSync(file)) {
        const temporary = file + '.tmp'; await fs.promises.writeFile(temporary, buffer, { mode: 0o600 }); await fs.promises.rename(temporary, file);
      }
      const { snapshotPath, ...metadata } = project; saved.push({ ...JSON.parse(JSON.stringify(metadata)), sourceHash: hash });
    }
    return { useResume, resume: useResume ? clean(resume, 30000) || null : null, resumeName: useResume ? resumeName : '', projects: saved,
      profile: { stories: useResume ? clean(profile.stories, 12000) : '', instructions: clean(profile.instructions, 12000) }, savedAt: new Date().toISOString() };
  }
  resolveSources(background) {
    return background.projects.map(project => {
      if (!HASH.test(project.sourceHash || '')) throw new Error('A saved project snapshot is unavailable. Update this interview’s background.');
      return { ...project, snapshotPath: path.join(this.sources, project.sourceHash + '.json') };
    });
  }
  delete(id) {
    if (this.active?.id === id) throw new Error('Open another interview before deleting this one.');
    fs.unlinkSync(this.file(id)); this.meta.delete(id);
    // Leave shared snapshots in place if any session is unreadable.
    if (this.warning) return;
    const used = new Set(); for (const session of this.meta.values()) for (const project of this.read(session.id).background.projects) used.add(project.sourceHash);
    for (const file of fs.readdirSync(this.sources)) if (file.endsWith('.json') && HASH.test(file.slice(0, -5)) && !used.has(file.slice(0, -5))) fs.unlinkSync(path.join(this.sources, file));
  }
}
module.exports = { InterviewSessionStore, prep, titleOf };
