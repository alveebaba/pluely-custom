'use strict';

class ChatTypingUI {
  constructor() {
    this.input = document.getElementById('messageInput');
    this.status = document.getElementById('chatTypingStatus');
    this.send = document.getElementById('sendButton');
    this.active = false;
    this.pending = false;
    this.desired = false;
    this.requestVersion = 0;
    this.pendingOperation = Promise.resolve(true);
    this.inputQueue = Promise.resolve();
    this.history = [];
    this.redo = [];
    this.input.addEventListener('click', () => this.setEnabled(true));
    const stopOutside = event => {
      if (event.target !== this.input) this.setEnabled(false);
    };
    document.addEventListener('pointerdown', stopOutside, true);
    document.addEventListener('click', stopOutside, true);
    this.resizeObserver = new ResizeObserver(() => this.updateRegion());
    this.resizeObserver.observe(this.input);
    window.addEventListener('resize', () => this.updateRegion());
    document.addEventListener('scroll', () => this.updateRegion(), true);
    document.getElementById('chatPasteButton').addEventListener('click', () => this.paste());
    this.send.addEventListener('click', event => {
      if (!this.active && !this.pending) return;
      event.preventDefault(); event.stopImmediatePropagation(); this.submit();
    }, true);
    window.electronAPI.onChatTypingState(state => {
      if (state.owner && state.owner !== 'chat-draft') return;
      if (!this.acceptNative(state)) return;
      // A late enable acknowledgement must not undo a newer outside click.
      if (state.active && !this.desired) return;
      if (!state.active && !this.pending) this.desired = false;
      this.applyState(state);
    });
    window.electronAPI.onChatTypingInput(input => {
      if ((input.owner && input.owner !== 'chat-draft') || !this.acceptNative(input)) return;
      const version = this.requestVersion;
      // Clipboard reads are asynchronous. Preserve the order of paste, typing,
      // cut and undo instead of applying later keystrokes before the paste.
      this.inputQueue = this.inputQueue.then(() => {
        if (this.active && version === this.requestVersion) return this.handleInput(input);
      }).catch(error => { this.status.textContent = error.message; });
    });
    this.applyState({ active: false });
  }

  applyState(state) {
    this.active = Boolean(state.active);
    this.input.classList.toggle('is-typing', this.active);
    this.status.textContent = state.error || (this.active
      ? 'Typing goes to Chat · Click outside the text box to stop' : 'Click the text box to type in Chat');
  }
  acceptNative(event) {
    const sequence = Number(String(event.requestId || '').match(/-chat-(\d+)$/)?.[1] || 0);
    if (sequence && sequence < (this.nativeSequence || 0)) return false;
    if (sequence) this.nativeSequence = sequence;
    return true;
  }

  inputRegion() {
    const rect = this.input.getBoundingClientRect();
    const clamp = value => Math.max(0, Math.min(1, value));
    return { left: clamp(rect.left / innerWidth), top: clamp(rect.top / innerHeight),
      right: clamp(rect.right / innerWidth), bottom: clamp(rect.bottom / innerHeight) };
  }

  async updateRegion() {
    if (!this.active || this.pending) return;
    if (this.regionPending) { this.regionDirty = true; return; }
    this.regionPending = true;
    try {
      // Updates can adjust an existing session, but can never start one.
      const result = await window.electronAPI.setChatTyping(true, this.inputRegion(), true);
      if (!result.success) throw new Error(result.error || 'The Chat text box is unavailable.');
    } catch (error) {
      this.status.textContent = error.message;
      this.setEnabled(false);
    } finally {
      this.regionPending = false;
      if (this.regionDirty) { this.regionDirty = false; this.updateRegion(); }
    }
  }

  setEnabled(enabled) {
    if (this.desired === enabled && (this.pending || this.active === enabled)) return this.pendingOperation;
    this.desired = enabled;
    const version = ++this.requestVersion;
    this.pending = true;
    if (!enabled) this.applyState({ active: false });
    this.status.textContent = enabled ? 'Enabling Chat typing…' : 'Stopping Chat typing…';
    this.pendingOperation = (async () => {
      try {
        const result = await window.electronAPI.setChatTyping(enabled, enabled ? this.inputRegion() : undefined);
        if (version === this.requestVersion) {
          if (!this.acceptNative(result)) return result.success;
          this.applyState(result);
          this.desired = Boolean(result.active);
          if (result.success && enabled && result.active) { this.history = []; this.redo = []; }
        }
        return result.success;
      } catch (error) {
        if (version === this.requestVersion) {
          this.desired = false;
          this.applyState({ active: false, error: error.message });
        }
        return false;
      } finally {
        if (version === this.requestVersion) {
          this.pending = false;
          if (enabled && this.active) this.updateRegion();
        }
      }
    })();
    return this.pendingOperation;
  }

  snapshot() {
    return { value: this.input.value, start: this.input.selectionStart, end: this.input.selectionEnd,
      direction: this.input.selectionDirection };
  }

  applyEdit(edit, remember = true) {
    if (remember && edit.value !== this.input.value) {
      this.history.push(this.snapshot());
      if (this.history.length > 100) this.history.shift();
      this.redo = [];
    }
    this.input.value = edit.value;
    this.input.setSelectionRange(edit.start, edit.end, edit.direction);
    this.input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async paste() {
    const version = this.requestVersion, before = this.snapshot();
    try {
      const result = await window.electronAPI.readClipboardText();
      if (!result.success) throw new Error(result.error);
      if (typeof result.text !== 'string') throw new Error('Clipboard text is unavailable.');
      if (version !== this.requestVersion || this.input.value !== before.value ||
        this.input.selectionStart !== before.start || this.input.selectionEnd !== before.end) return;
      this.applyEdit(window.editChatDraft(before.value, before.start, before.end, { text: result.text }));
    } catch (error) { this.status.textContent = error.message || 'Clipboard text is unavailable.'; }
  }

  async submit() {
    if (this.submitting) return;
    this.submitting = true;
    try {
      if (await this.setEnabled(false)) this.send.click();
    } finally { this.submitting = false; }
  }

  async handleInput(input) {
    if (!this.active) return;
    const before = this.snapshot(), version = this.requestVersion;
    const edit = window.editChatDraft(before.value, before.start, before.end, input, before.direction);
    if (edit.action === 'Send') return this.submit();
    if (edit.action === 'Paste') return this.paste();
    if (edit.action === 'Copy' || edit.action === 'Cut') {
      if (before.start !== before.end) {
        const copied = await window.electronAPI.copyToClipboard(before.value.slice(before.start, before.end));
        if (!copied) throw new Error('The selected text could not be copied.');
        if (edit.action === 'Cut' && this.active && version === this.requestVersion && this.input.value === before.value) {
          this.applyEdit(window.editChatDraft(before.value, before.start, before.end, { text: '' }));
        }
      }
      return;
    }
    if (edit.action === 'Undo' || edit.action === 'Redo') {
      const source = edit.action === 'Undo' ? this.history : this.redo;
      const target = edit.action === 'Undo' ? this.redo : this.history;
      const previous = source.pop();
      if (previous) { target.push(before); this.applyEdit(previous, false); }
      return;
    }
    this.applyEdit(edit);
  }
}

document.addEventListener('DOMContentLoaded', () => { window.chatTypingUI = new ChatTypingUI(); });
