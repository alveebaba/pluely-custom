'use strict';

const { EventEmitter } = require('events');

const OVERLAY_CHANNELS = Object.freeze({
  transcriptFinal: 'interview-copilot:transcript-final',
  answerStart: 'interview-copilot:answer-start',
  answerChunk: 'interview-copilot:answer-chunk',
  answerComplete: 'interview-copilot:answer-complete',
  answerError: 'interview-copilot:answer-error',
  answerClear: 'interview-copilot:answer-clear',
  listeningState: 'interview-copilot:listening-state',
  action: 'interview-copilot:action',
});

const OVERLAY_ACTIONS = Object.freeze({
  toggleOverlay: 'toggle-overlay',
  toggleListening: 'toggle-listening',
  answerCurrentQuestion: 'answer-current-question',
  captureCodingProblem: 'capture-coding-problem',
  clearCurrentAnswer: 'clear-current-answer',
});

const ANSWER_STATES = Object.freeze({
  idle: 'idle',
  loading: 'loading',
  streaming: 'streaming',
  complete: 'complete',
  error: 'error',
});

function normalizeTranscriptEntry(entry = {}) {
  const text = String(entry.text || '').trim();
  if (!text) return null;
  if (entry.source !== 'You' && entry.source !== 'Interviewer') {
    throw new TypeError('Transcript source must be You or Interviewer');
  }
  return {
    timestamp: entry.timestamp || new Date().toISOString(),
    source: entry.source,
    text,
    finalized: true,
  };
}

/**
 * Small serializable model shared by an Electron preload bridge and a compact
 * renderer. It intentionally ignores partial transcripts.
 */
class CompactOverlayModel extends EventEmitter {
  constructor(options = {}) {
    super();
    this._maxTranscriptEntries = options.maxTranscriptEntries || 12;
    this._maxTranscriptCharacters = options.maxTranscriptCharacters || 4_000;
    this._state = {
      answer: { status: ANSWER_STATES.idle, text: '', error: null, questionId: null },
      transcript: [],
      listening: { state: 'idle', error: null },
    };
  }

  addTranscript(entry) {
    if (entry && entry.finalized === false) return false;
    const normalized = normalizeTranscriptEntry(entry);
    if (!normalized) return false;
    this._state.transcript.push(normalized);
    this._trimTranscript();
    this._changed('transcript');
    return true;
  }

  _trimTranscript() {
    while (this._state.transcript.length > this._maxTranscriptEntries) {
      this._state.transcript.shift();
    }
    let characters = this._state.transcript.reduce((total, item) => total + item.text.length, 0);
    while (characters > this._maxTranscriptCharacters && this._state.transcript.length > 1) {
      characters -= this._state.transcript.shift().text.length;
    }
  }

  startAnswer(payload = {}) {
    this._state.answer = {
      status: ANSWER_STATES.loading,
      text: '',
      error: null,
      questionId: payload.questionId || null,
    };
    this._changed('answer');
  }

  appendAnswerChunk(payload) {
    const text = typeof payload === 'string' ? payload : String((payload && payload.text) || '');
    if (!text) return false;
    this._state.answer.status = ANSWER_STATES.streaming;
    this._state.answer.text += text;
    this._state.answer.error = null;
    this._changed('answer');
    return true;
  }

  completeAnswer(payload = {}) {
    if (typeof payload === 'string') this._state.answer.text = payload;
    else if (Object.prototype.hasOwnProperty.call(payload, 'text')) {
      this._state.answer.text = String(payload.text || '');
    }
    this._state.answer.status = ANSWER_STATES.complete;
    this._state.answer.error = null;
    this._changed('answer');
  }

  failAnswer(error) {
    const message = error instanceof Error ? error.message : String((error && error.message) || error || 'Answer failed');
    this._state.answer.status = ANSWER_STATES.error;
    this._state.answer.error = message;
    this._changed('answer');
  }

  clearAnswer() {
    this._state.answer = { status: ANSWER_STATES.idle, text: '', error: null, questionId: null };
    this._changed('answer');
  }

  setListening(payload) {
    const state = typeof payload === 'string' ? payload : payload.state;
    this._state.listening = {
      state,
      error: payload && payload.error ? String(payload.error) : null,
    };
    this._changed('listening');
  }

  apply(channel, payload) {
    switch (channel) {
      case OVERLAY_CHANNELS.transcriptFinal: return this.addTranscript(payload);
      case OVERLAY_CHANNELS.answerStart: return this.startAnswer(payload);
      case OVERLAY_CHANNELS.answerChunk: return this.appendAnswerChunk(payload);
      case OVERLAY_CHANNELS.answerComplete: return this.completeAnswer(payload);
      case OVERLAY_CHANNELS.answerError: return this.failAnswer(payload);
      case OVERLAY_CHANNELS.answerClear: return this.clearAnswer();
      case OVERLAY_CHANNELS.listeningState: return this.setListening(payload);
      default: return false;
    }
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this._state));
  }

  _changed(section) {
    this.emit('change', this.snapshot(), section);
  }
}

/**
 * Bridge shape accepted here is deliberately tiny: on(channel, callback)
 * returns an optional unsubscribe, and send(channel, payload) emits actions.
 */
function bindCompactOverlayBridge(bridge, model, render) {
  if (!bridge || typeof bridge.on !== 'function') throw new TypeError('bridge.on is required');
  const unbind = [];
  for (const channel of Object.values(OVERLAY_CHANNELS)) {
    if (channel === OVERLAY_CHANNELS.action) continue;
    const unsubscribe = bridge.on(channel, (payload) => model.apply(channel, payload));
    if (typeof unsubscribe === 'function') unbind.push(unsubscribe);
  }
  const onChange = (state) => render(state);
  model.on('change', onChange);
  render(model.snapshot());

  return {
    action(action, payload = {}) {
      if (!Object.values(OVERLAY_ACTIONS).includes(action)) throw new TypeError(`Unknown overlay action: ${action}`);
      bridge.send(OVERLAY_CHANNELS.action, { action, ...payload });
    },
    dispose() {
      for (const unsubscribe of unbind) unsubscribe();
      model.removeListener('change', onChange);
    },
  };
}

module.exports = {
  ANSWER_STATES,
  CompactOverlayModel,
  OVERLAY_ACTIONS,
  OVERLAY_CHANNELS,
  bindCompactOverlayBridge,
  normalizeTranscriptEntry,
};
