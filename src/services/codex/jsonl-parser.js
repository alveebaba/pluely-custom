'use strict';

const { CodexServiceError } = require('./errors');

function eventErrorMessage(event) {
  if (!event || typeof event !== 'object') {
    return null;
  }
  if (typeof event.message === 'string') {
    return event.message;
  }
  if (typeof event.error === 'string') {
    return event.error;
  }
  if (event.error && typeof event.error.message === 'string') {
    return event.error.message;
  }
  if (event.turn && event.turn.error && typeof event.turn.error.message === 'string') {
    return event.turn.error.message;
  }
  return null;
}

function textFromItem(item) {
  if (!item || item.type !== 'agent_message') {
    return null;
  }
  if (typeof item.text === 'string') {
    return item.text;
  }
  if (Array.isArray(item.content)) {
    const parts = item.content
      .filter(part => part && (part.type === 'output_text' || part.type === 'text'))
      .map(part => part.text)
      .filter(text => typeof text === 'string');
    return parts.length ? parts.join('') : null;
  }
  return null;
}

class CodexJsonlParser {
  constructor(options = {}) {
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
    this.onAssistantText = typeof options.onAssistantText === 'function'
      ? options.onAssistantText
      : () => {};
    this.buffer = '';
    this.itemTypes = new Map();
    this.itemText = new Map();
    this.latestAssistantText = '';
    this.finalAssistantText = '';
    this.threadId = null;
    this.cliError = null;
  }

  feed(chunk) {
    this.buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop();
    for (const line of lines) {
      this.processLine(line);
    }
  }

  end() {
    if (this.buffer.trim()) {
      this.processLine(this.buffer);
    }
    this.buffer = '';
  }

  processLine(line) {
    const trimmed = String(line).trim();
    if (!trimmed) {
      return;
    }

    let event;
    try {
      event = JSON.parse(trimmed);
    } catch (error) {
      throw new CodexServiceError(
        'CODEX_MALFORMED_OUTPUT',
        'Codex returned output that was not valid JSON Lines.',
        { details: { linePreview: trimmed.slice(0, 160) }, cause: error }
      );
    }
    this.processEvent(event);
  }

  processEvent(event) {
    if (!event || typeof event !== 'object') {
      return;
    }
    if (event.type !== 'item.delta' && event.item?.type !== 'reasoning') {
      const item = event.item;
      if (item?.type !== 'agent_message' || event.type === 'item.completed') this.onEvent({
        type: event.type, threadId: event.thread_id, usage: event.usage,
        item: item ? { id: item.id, type: item.type, status: item.status, command: item.command, tool: item.tool,
          server: item.server, exitCode: item.exit_code, output: item.aggregated_output, error: item.error } : undefined,
      });
    }

    if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
      this.threadId = event.thread_id;
      return;
    }

    if (event.type === 'error' || event.type === 'turn.failed') {
      this.cliError = eventErrorMessage(event) || 'Codex reported an unsuccessful turn.';
      return;
    }

    const item = event.item;
    const itemId = (item && item.id) || event.item_id || 'agent-message';
    if (item && item.type) {
      this.itemTypes.set(itemId, item.type);
    }

    const knownType = (item && item.type) || this.itemTypes.get(itemId);
    if (knownType !== 'agent_message') {
      return;
    }

    if (event.type === 'item.delta') {
      const delta = typeof event.delta === 'string'
        ? event.delta
        : event.delta && typeof event.delta.text === 'string'
          ? event.delta.text
          : '';
      if (!delta) {
        return;
      }
      const fullText = `${this.itemText.get(itemId) || ''}${delta}`;
      this.itemText.set(itemId, fullText);
      this.latestAssistantText = fullText;
      this.onAssistantText({ text: delta, fullText, itemId, final: false });
      return;
    }

    const fullText = textFromItem(item);
    if (fullText == null) {
      return;
    }
    const previous = this.itemText.get(itemId) || '';
    const delta = fullText.startsWith(previous) ? fullText.slice(previous.length) : fullText;
    this.itemText.set(itemId, fullText);
    this.latestAssistantText = fullText;
    const final = event.type === 'item.completed';
    if (final) {
      this.finalAssistantText = fullText;
    }
    if (delta) {
      this.onAssistantText({ text: delta, fullText, itemId, final });
    }
  }

  getFinalText() {
    return (this.finalAssistantText || this.latestAssistantText).trim();
  }
}

module.exports = {
  CodexJsonlParser,
  eventErrorMessage,
  textFromItem
};
