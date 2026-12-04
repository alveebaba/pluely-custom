'use strict';

class ProjectFieldTyping {
  constructor(root, fields, status, options = {}) {
    this.root = root; this.fields = fields; this.status = status;
    this.owner = options.owner || 'project'; this.setTyping = options.setTyping || window.electronAPI.setProjectTyping;
    this.clipRoot = options.clipRoot || root.closest('#shortcutsPopover');
    this.field = null; this.desired = null; this.active = false; this.pending = false; this.version = 0;
    this.histories = new WeakMap(); this.inputQueue = Promise.resolve(); this.contentEpoch = 0;
    for (const field of fields) field.addEventListener('click', () => this.select(field));
    const outside = event => { if (event.target !== this.desired) this.stop(); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('click', outside, true);
    window.electronAPI.onChatTypingState(state => {
      if (state.owner && state.owner !== this.owner) return;
      if (!this.acceptNative(state)) return;
      this.nativeState = state;
      if (this.pending) return;
      if (!state.active) { this.desired = null; this.version += 1; }
      this.apply(Boolean(state.active && this.desired), state.error);
    });
    window.electronAPI.onChatTypingInput(input => {
      if (input.owner && input.owner !== this.owner) return;
      if (!this.acceptNative(input)) return;
      const field = this.field, version = this.version;
      this.inputQueue = this.inputQueue.then(() => {
        if (this.active && this.field === field && this.version === version) return this.edit(input);
      }).catch(error => { this.status.textContent = error.message; });
    });
    this.observer = new ResizeObserver(() => this.updateRegion());
    fields.forEach(field => this.observer.observe(field));
    document.addEventListener('scroll', () => this.updateRegion(), true);
    window.addEventListener('resize', () => this.updateRegion());
    const popover = this.clipRoot || root;
    this.visibility = new MutationObserver(() => { if (this.desired && !this.region(this.desired)) this.stop(); });
    this.visibility.observe(popover, { subtree: true, attributes: true, attributeFilter: ['hidden', 'class', 'style', 'open'] });
  }
  region(field) {
    if (!field?.isConnected || !field.getClientRects().length) return null;
    if (field.checkVisibility && !field.checkVisibility({ checkVisibilityCSS: true })) return null;
    const rect = field.getBoundingClientRect(), clip = this.clipRoot?.getBoundingClientRect();
    const left = Math.max(0, rect.left, clip?.left || 0), top = Math.max(0, rect.top, clip?.top || 0);
    const right = Math.min(innerWidth, rect.right, clip?.right ?? innerWidth), bottom = Math.min(innerHeight, rect.bottom, clip?.bottom ?? innerHeight);
    return right > left && bottom > top ? { left: left / innerWidth, top: top / innerHeight, right: right / innerWidth, bottom: bottom / innerHeight } : null;
  }
  acceptNative(event) {
    const sequence = Number(String(event.requestId || '').match(/-chat-(\d+)$/)?.[1] || 0);
    if (sequence && sequence < (this.nativeSequence || 0)) return false;
    if (sequence) this.nativeSequence = sequence;
    return true;
  }
  apply(active, error) {
    this.active = active;
    for (const field of this.fields) field.classList.toggle('is-typing', active && field === this.field);
    this.status.textContent = error || (active ? 'Typing in this field · Enter or Escape finishes' + (this.field?.tagName === 'TEXTAREA' ? ' · Shift+Enter adds a line' : '') : 'Click a field to type or paste');
  }
  async select(field) {
    if (this.desired === field && (this.pending || this.active)) return;
    const region = this.region(field); if (!region) return;
    this.apply(false); this.field = field; this.desired = field; this.pending = true; this.lastRegion = null;
    const version = ++this.version;
    try {
      const result = await this.setTyping(true, region);
      if (version !== this.version) return;
      if (!this.acceptNative(result)) return;
      const state = this.nativeState && this.nativeState.requestId === result.requestId ? this.nativeState : result;
      this.desired = result.success && state.active ? field : null;
      this.apply(Boolean(this.desired), result.error || state.error);
    } catch (error) {
      if (version === this.version) { this.desired = null; this.apply(false, error.message); }
    } finally { if (version === this.version) { this.pending = false; this.updateRegion(); } }
  }
  async stop() {
    if (!this.desired && !this.pending && !this.active) return;
    const version = ++this.version;
    this.desired = null; this.pending = true; this.apply(false);
    try { await this.setTyping(false); }
    catch (error) { if (version === this.version) this.status.textContent = error.message; }
    finally { if (version === this.version) this.pending = false; }
  }
  reset() {
    this.stop(); this.version += 1; this.desired = null; this.pending = false;
    this.contentEpoch += 1;
    this.apply(false); this.histories = new WeakMap(); this.field = null; this.lastRegion = null;
  }
  async updateRegion() {
    if (!this.active || this.pending) return;
    if (this.updatingRegion) { this.regionDirty = true; return; }
    const version = this.version;
    const region = this.region(this.field);
    if (!region) return this.stop();
    const signature = JSON.stringify(region); if (signature === this.lastRegion) return;
    this.lastRegion = signature; this.updatingRegion = true;
    try {
      const result = await this.setTyping(true, region, true);
      if (version === this.version && (!result.success || !result.active)) await this.stop();
    } catch (_) { if (version === this.version) await this.stop(); }
    finally { this.updatingRegion = false; if (this.regionDirty) { this.regionDirty = false; this.updateRegion(); } }
  }
  snapshot(field = this.field) { return { value: field.value, start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection }; }
  history(field = this.field) {
    if (!this.histories.has(field)) this.histories.set(field, { undo: [], redo: [] });
    return this.histories.get(field);
  }
  applyEdit(field, edit, remember = true) {
    if (remember && field.value !== edit.value) {
      const history = this.history(field); history.undo.push(this.snapshot(field));
      if (history.undo.length > 100) history.undo.shift(); history.redo = [];
    }
    field.value = field.maxLength > 0 ? edit.value.slice(0, field.maxLength) : edit.value;
    field.setSelectionRange(Math.min(edit.start, field.value.length), Math.min(edit.end, field.value.length), edit.direction);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  async paste(field = this.field, { requireActive = false } = {}) {
    if (!field || !this.region(field)) return;
    const before = this.snapshot(field), version = this.version, epoch = this.contentEpoch;
    const result = await window.electronAPI.readClipboardText(); if (!result.success) throw new Error(result.error);
    if (typeof result.text !== 'string') throw new Error('Clipboard text is unavailable.');
    // A Paste button remains valid after native typing stops. A keyboard paste
    // belongs only to its active session; neither may overwrite a newer edit.
    if (epoch !== this.contentEpoch || !this.region(field) || field.value !== before.value ||
      field.selectionStart !== before.start || field.selectionEnd !== before.end) return;
    if (requireActive && (this.version !== version || !this.active || this.field !== field)) return;
    if (field.tagName !== 'TEXTAREA' && result.kind === 'files' && result.paths?.length > 1) {
      throw new Error('Copy one file or folder path for this field.');
    }
    let text = field.tagName === 'TEXTAREA' ? result.text : result.text.replace(/[\r\n]/g, '');
    // Fit the insertion while preserving the existing text after the selection.
    if (field.maxLength > 0) text = text.slice(0, Math.max(0, field.maxLength - before.value.length + before.end - before.start));
    this.applyEdit(field, window.editChatDraft(before.value, before.start, before.end, { text }));
  }
  async edit(input) {
    const field = this.field, before = this.snapshot(), version = this.version;
    if (!this.region(field)) return this.stop();
    if (input.key === 'Tab' || (input.key === 'Enter' && (field.tagName !== 'TEXTAREA' || !input.shift))) return this.stop();
    if (input.key === 'Enter') input = { text: '\n' };
    const edit = window.editChatDraft(before.value, before.start, before.end, input, before.direction);
    if (edit.action === 'Paste') return this.paste(field, { requireActive: true });
    if (edit.action === 'Copy' || edit.action === 'Cut') {
      if (before.start !== before.end && await window.electronAPI.copyToClipboard(before.value.slice(before.start, before.end))) {
        if (edit.action === 'Cut' && this.active && version === this.version && this.field === field && field.value === before.value) this.applyEdit(field, window.editChatDraft(before.value, before.start, before.end, { text: '' }));
      }
      return;
    }
    if (edit.action === 'Undo' || edit.action === 'Redo') {
      const history = this.history(), source = edit.action === 'Undo' ? history.undo : history.redo;
      const target = edit.action === 'Undo' ? history.redo : history.undo, previous = source.pop();
      if (previous) { target.push(before); this.applyEdit(field, previous, false); } return;
    }
    this.applyEdit(field, edit);
  }
}
window.ProjectFieldTyping = ProjectFieldTyping;
