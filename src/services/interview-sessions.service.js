'use strict';
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { InterviewSessionStore, prep } = require('./interview-session-store');
const timeout = (promise, milliseconds) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The previous answer is still stopping. Please try opening the interview again.')), milliseconds); })]).finally(() => clearTimeout(timer));
};
class InterviewSessionsService extends EventEmitter {
  constructor({ directory, controller, resume, projects, stopTyping = async () => {} }) {
    super(); this.store = new InterviewSessionStore(directory); this.controller = controller;
    this.resume = resume; this.projects = projects; this.stopTyping = stopTyping; this.queue = Promise.resolve(); this.changing = false;
    controller.sessionTransition = true;
    controller.on('conversation-entry', entry => {
      if (entry.sessionId && entry.source !== 'Assistant') this.record(entry.sessionId, entry);
    });
    controller.on('answer', result => {
      const id = result.question?.sessionId; if (!id) return;
      this.record(id, { source: 'Assistant', text: result.text || result.response || '', kind: 'answer',
        metadata: { target: result.question.target || 'overlay', intent: result.question.intent || 'answer', jobId: result.question.jobId,
          model: result.model, reasoningEffort: result.reasoningEffort, durationMs: result.durationMs,
          sources: result.sources || [], contextLabel: result.contextLabel || '', contextNotices: result.contextNotices || [] } });
      if (result.question.requiresScreenshot) this.safeWrite(() => this.store.update(id, { lastScreenContext: controller.lastScreenContext }));
    });
    controller.on('listening', state => {
      if (state.active && this.store.active) {
        this.safeWrite(() => this.store.update(this.store.active.id, { status: 'active', archived: false, mode: 'interview' }));
        controller.sessionPrep = { ...controller.sessionPrep, mode: 'interview' }; this.notify();
      }
    });
    controller.on('clear', () => { if (this.store.active) { this.safeWrite(() => this.store.clear(this.store.active.id)); this.emit('activated', this.state()); } });
    this.ready = this.initialize();
  }
  async initialize() {
    if (!this.store.active) {
      const existing = this.store.list()[0];
      const doc = existing ? this.store.activate(existing.id) : this.store.create({}, await this.background({}));
      this.store.activate(doc.id);
    }
    this.applyActive(); return this.state();
  }
  safeWrite(action) {
    try { return action(); }
    catch (error) { this.store.warning = error.message; this.emit('storage-error', error); return null; }
  }
  record(id, entry) {
    const doc = this.safeWrite(() => this.store.append(id, entry));
    if (doc && id === this.controller.sessionId) this.controller.sessionPrep = { ...this.controller.sessionPrep, title: doc.title, chatBackground: doc.chatBackground || '' };
    const message = doc?.messages.at(-1) || { ...entry, id: randomUUID(), timestamp: entry.timestamp || new Date().toISOString(), persisted: false };
    this.emit('entry', { sessionId: id, entry: message, summary: doc ? this.store.summary(doc) : null });
    if (!doc) this.notify();
  }
  state() { return { sessions: this.store.list(), active: this.store.view(), warning: this.store.warning, legacyImported: this.store.preferences.legacyImported, changing: this.changing }; }
  notify() { this.emit('changed', { sessions: this.store.list(), activeId: this.store.active?.id, warning: this.store.warning, changing: this.changing }); }
  run(action) {
    const operation = this.queue.then(async () => { await this.ready; return action(); });
    this.queue = operation.catch(() => {}); return operation;
  }
  async options() {
    await this.projects.ready;
    const resume = await this.currentResume();
    return { resume: { ...this.resume.status(), ready: Boolean(resume.text), fileName: resume.name }, projects: this.projects.state().projects
      .filter(project => (project.scope || 'project') === 'project').map(project => ({ id: project.id, name: project.name,
      enabled: project.enabled, available: project.kind !== 'github' || project.snapshot.revision.visibility === 'public' })) };
  }
  async currentResume() {
    let text = await this.resume.getContext();
    if (text === undefined && this.controller.codex?.promptBuilder) text = (await this.controller.codex.promptBuilder.loadProfile()).resume;
    return { text: text || null, name: this.resume.status().fileName || (text ? 'Profile resume' : '') };
  }
  async background(input, old = null) {
    const useResume = Object.hasOwn(input, 'useResume') ? input.useResume !== false : old?.background.useResume ?? true;
    const selectedIds = Array.isArray(input.projectIds) ? [...new Set(input.projectIds)].slice(0, 20) : old ? old.background.projects.map(project => project.id) : null;
    let sources;
    if (old && input.refreshBackground !== true) {
      const previous = this.store.resolveSources(old.background);
      const added = await this.projects.sessionSources(selectedIds.filter(id => !previous.some(project => project.id === id)));
      sources = selectedIds.map(id => previous.find(project => project.id === id) || added.find(project => project.id === id));
    } else sources = await this.projects.sessionSources(selectedIds);
    const current = old && input.refreshBackground !== true && useResume === old.background.useResume
      ? { text: old.background.resume, name: old.background.resumeName } : useResume ? await this.currentResume() : { text: null, name: '' };
    const profile = old && input.refreshBackground !== true ? old.background.profile || {} : await this.controller.codex?.promptBuilder?.loadProfile() || {};
    return this.store.snapshotBackground({ useResume, resume: current.text, resumeName: current.name, projects: sources, profile });
  }
  applyActive() {
    const doc = this.store.active;
    this.controller.restoreSession(doc, { resume: doc.background.resume, profile: doc.background.profile, projects: this.store.resolveSources(doc.background) });
  }
  async suspend() {
    this.changing = true; this.notify();
    // Register the stop acknowledgment before sending stop, including when a
    // prior mic click has already begun draining buffered audio.
    const drain = this.controller.sidecar?.stopAndDrain?.() || Promise.resolve();
    const finished = this.controller.beginSessionTransition();
    await Promise.all([drain, timeout(finished, 20000), this.stopTyping()]);
  }
  async transition(action) {
    try {
      await this.suspend(); await action(); this.applyActive(); this.emit('activated', this.state()); return this.state();
    } finally { this.changing = false; this.controller.sessionTransition = false; this.notify(); }
  }
  create(input = {}) {
    return this.run(() => this.transition(async () => {
      const background = input.copyFrom ? this.store.read(input.copyFrom).background : await this.background(input);
      const details = input.copyFrom ? { ...prep(this.store.read(input.copyFrom)), title: input.title || 'Interview prep copy' } : input;
      const doc = this.store.create(details, background);
      if (input.copyFrom) this.store.update(doc.id, { chatBackground: this.store.read(input.copyFrom).chatBackground || '' });
      this.store.activate(doc.id);
    }));
  }
  open(id) {
    return this.run(async () => {
      if (!this.store.meta.has(id)) throw new Error('This interview is no longer available.');
      if (id === this.store.active.id) return this.state();
      return this.transition(async () => { this.store.activate(id); });
    });
  }
  update(id, input = {}) {
    return this.run(async () => {
      const old = this.store.active.id === id ? this.store.active : this.store.read(id);
      const patch = prep({ ...old, ...input });
      if (['prep', 'interview'].includes(input.mode)) patch.mode = input.mode;
      if (input.mode === 'prep' && id === this.store.active.id && this.controller.listening) return this.transition(async () => { this.store.update(id, patch); });
      if (input.refreshBackground || Object.hasOwn(input, 'useResume') || Array.isArray(input.projectIds)) patch.background = await this.background(input, old);
      this.store.update(id, patch);
      if (id === this.store.active.id) {
        const doc = this.store.active;
        this.controller.sessionPrep = { id: doc.id, ...prep(doc), mode: doc.mode || 'prep', chatBackground: doc.chatBackground || '' };
        this.controller.sessionBackground = { resume: doc.background.resume, profile: doc.background.profile, projects: this.store.resolveSources(doc.background) };
      }
      this.notify(); return this.state();
    });
  }
  finish() { return this.run(() => this.transition(async () => { this.store.update(this.store.active.id, { status: 'finished' }); })); }
  archive(id, archived) {
    return this.run(async () => {
      if (id === this.store.active.id && archived) return this.transition(async () => { this.store.update(id, { archived: true, status: 'finished' }); });
      this.store.update(id, { archived: Boolean(archived) }); this.notify(); return this.state();
    });
  }
  delete(id) { return this.run(async () => { this.store.delete(id); await this.controller.diagnostics?.remove(id); this.notify(); return this.state(); }); }
  draft(id, text) {
    if (id !== this.store.active?.id || this.changing) return;
    this.safeWrite(() => this.store.update(id, { draft: String(text || '').slice(0, 24000) }));
  }
  importLegacy(entries) { return this.run(async () => { this.store.importLegacy(entries); this.notify(); return this.state(); }); }
}
module.exports = { InterviewSessionsService };
