'use strict';

const MAX_SSE_EVENT_CHARS = 2_000_000;

class SseParser {
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.buffer = '';
    this.event = '';
    this.data = [];
    this.eventChars = 0;
    this.atStart = true;
  }

  push(chunk) {
    this.buffer += String(chunk || '');
    let start = 0;
    for (let index = 0; index < this.buffer.length; index += 1) {
      const character = this.buffer[index];
      if (character !== '\r' && character !== '\n') continue;
      // Keep a trailing CR until the next chunk so CRLF split across chunks is
      // treated as one delimiter. end() resolves it as a legal bare CR.
      if (character === '\r' && index === this.buffer.length - 1) break;
      this._line(this.buffer.slice(start, index));
      if (character === '\r' && this.buffer[index + 1] === '\n') index += 1;
      start = index + 1;
    }
    this.buffer = this.buffer.slice(start);
  }

  end() {
    if (this.buffer.endsWith('\r')) {
      this._line(this.buffer.slice(0, -1));
    } else if (this.buffer) {
      this._line(this.buffer);
    }
    this.buffer = '';
    this._dispatch();
  }

  _line(line) {
    if (this.atStart) {
      this.atStart = false;
      if (line.charCodeAt(0) === 0xfeff) line = line.slice(1);
    }
    if (line === '') {
      this._dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.event = value;
    if (field === 'data') {
      this.eventChars += value.length;
      if (this.eventChars > MAX_SSE_EVENT_CHARS) throw new Error('OpenCode returned an oversized streaming event.');
      this.data.push(value);
    }
  }

  _dispatch() {
    if (!this.data.length) {
      this.event = '';
      this.eventChars = 0;
      return;
    }
    const event = { event: this.event || 'message', data: this.data.join('\n') };
    this.event = '';
    this.data = [];
    this.eventChars = 0;
    this.onEvent(event);
  }
}

module.exports = { MAX_SSE_EVENT_CHARS, SseParser };
