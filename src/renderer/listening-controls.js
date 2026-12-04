'use strict';

const { EventEmitter } = require('events');

const LISTENING_STATES = Object.freeze({
  idle: 'idle',
  starting: 'starting',
  listening: 'listening',
  stopping: 'stopping',
  error: 'error',
});

class ListeningControls extends EventEmitter {
  constructor(options = {}) {
    super();
    if (typeof options.start !== 'function' || typeof options.stop !== 'function') {
      throw new TypeError('ListeningControls requires start and stop functions');
    }
    this._start = options.start;
    this._stop = options.stop;
    this._state = options.initialState || LISTENING_STATES.idle;
    this._error = null;
    this._transition = null;
  }

  get state() {
    return this._state;
  }

  snapshot() {
    return {
      state: this._state,
      error: this._error,
      busy: this._state === LISTENING_STATES.starting || this._state === LISTENING_STATES.stopping,
      actionLabel: this._state === LISTENING_STATES.listening ? 'Stop listening' : 'Start listening',
    };
  }

  start() {
    if (this._state === LISTENING_STATES.listening) return Promise.resolve(this.snapshot());
    if (this._transition) return this._transition;
    this._setState(LISTENING_STATES.starting);
    this._transition = Promise.resolve()
      .then(() => this._start())
      .then((result) => {
        if (result && result.success === false) throw new Error(result.error || 'Listening could not start');
        this._setState(LISTENING_STATES.listening);
        return this.snapshot();
      })
      .catch((error) => {
        this._setState(LISTENING_STATES.error, error.message);
        throw error;
      })
      .finally(() => { this._transition = null; });
    return this._transition;
  }

  stop() {
    if (this._state === LISTENING_STATES.idle) return Promise.resolve(this.snapshot());
    if (this._transition) return this._transition;
    this._setState(LISTENING_STATES.stopping);
    this._transition = Promise.resolve()
      .then(() => this._stop())
      .then((result) => {
        if (result && result.success === false) throw new Error(result.error || 'Listening could not stop');
        this._setState(LISTENING_STATES.idle);
        return this.snapshot();
      })
      .catch((error) => {
        this._setState(LISTENING_STATES.error, error.message);
        throw error;
      })
      .finally(() => { this._transition = null; });
    return this._transition;
  }

  toggle() {
    return this._state === LISTENING_STATES.listening ? this.stop() : this.start();
  }

  applyBackendState(payload) {
    const state = typeof payload === 'string' ? payload : payload.state;
    if (!Object.values(LISTENING_STATES).includes(state)) {
      throw new TypeError(`Unknown listening state: ${state}`);
    }
    this._setState(state, payload && payload.error);
    return this.snapshot();
  }

  _setState(state, error = null) {
    this._state = state;
    this._error = error ? String(error) : null;
    this.emit('change', this.snapshot());
  }
}

module.exports = {
  LISTENING_STATES,
  ListeningControls,
};
