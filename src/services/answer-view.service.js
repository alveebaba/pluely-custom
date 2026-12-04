'use strict';
// Only the latest requested task can advance the live view. History browsing
// remains stable until the user returns to live or explicitly requests a task.
class AnswerView {
  constructor({ notify, display, loading }) { this.notify = notify; this.display = display; this.loading = loading; this.reset(); }
  reset() { this.entries = []; this.currentId = null; this.followingLatest = true; this.notify?.(this.state()); }
  find(id) { return this.entries.find(entry => entry.id === id); }
  update(question, phase, extra = {}) {
    if (!question?.jobId || question.target === 'chat') return false;
    let entry = this.find(question.jobId);
    const created = !entry;
    if (!entry) {
      entry = { id: question.jobId, question: question.label || question.question, startedAt: Date.now(), phase };
      if (question.manual) this.followingLatest = true;
      this.entries.push(entry);
      while (this.entries.length > 20) {
        const index = this.entries.findIndex(item => item.id !== this.currentId && ['ready', 'failed', 'cancelled', 'replaced'].includes(item.phase));
        if (index < 0) break;
        this.entries.splice(index, 1);
      }
    }
    Object.assign(entry, { phase }, extra);
    const current = this.find(this.currentId);
    if (created && this.followingLatest && current && !current.content) {
      this.currentId = entry.id;
      if (current.preview) this.loading();
    }
    if (!current || (!current.content && !current.preview && ['cancelled', 'replaced'].includes(current.phase))) this.currentId = entry.id;
    this.notify(this.state());
    return this.currentId === entry.id;
  }
  start(question) {
    const selected = this.update(question, 'preparing');
    if (selected && !this.find(question.jobId)?.content) this.loading();
    return selected;
  }
  chunk(question, delta) {
    const entry = this.find(question.jobId);
    if (entry) entry.preview = ((entry.preview || '') + delta).slice(0, 100000);
    return this.currentId === question.jobId && this.entries.at(-1)?.id === question.jobId;
  }
  complete(question, content, metadata) {
    this.update(question, metadata.error ? 'failed' : 'ready', { content, metadata, preview: '' });
    if (!metadata.error && this.followingLatest && this.entries.at(-1)?.id === question.jobId) this.currentId = question.jobId;
    if (this.currentId === question.jobId && (!this.followingLatest || this.entries.at(-1)?.id === question.jobId)) this.display(content, metadata);
    this.notify(this.state());
  }
  select(id, { live = false } = {}) {
    if (live) {
      this.followingLatest = true;
      id = this.entries.at(-1)?.content ? this.entries.at(-1).id : this.currentId;
    }
    const entry = this.find(id);
    if (!entry?.content) { if (live) this.notify(this.state()); return live; }
    if (!live) this.followingLatest = false;
    this.currentId = id; this.display(entry.content, entry.metadata); this.notify(this.state()); return true;
  }
  state() {
    const summarize = entry => entry ? { id: entry.id, question: entry.question, phase: entry.phase, startedAt: entry.startedAt,
      profile: entry.profile, model: entry.model, reasoningEffort: entry.reasoningEffort, ready: Boolean(entry.content) } : null;
    return { followingLatest: this.followingLatest, current: summarize(this.find(this.currentId)), latest: summarize(this.entries.at(-1)), answers: this.entries.filter(entry => entry.content).map(summarize) };
  }
}
module.exports = AnswerView;
