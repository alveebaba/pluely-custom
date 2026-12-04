'use strict';

const MAX_ERROR_MESSAGE_CHARS = 6000;

function boundedMessage(value, fallback = 'OpenCode request failed.') {
  const message = typeof value === 'string' && value.trim() ? value.trim() : fallback;
  return message.slice(0, MAX_ERROR_MESSAGE_CHARS);
}

class OpenCodeServiceError extends Error {
  constructor(code, message, options = {}) {
    super(boundedMessage(message));
    this.name = 'OpenCodeServiceError';
    this.code = code;
    this.retryable = Boolean(options.retryable);
    this.setupAction = options.setupAction || null;
    this.details = options.details || null;
    if (options.cause) this.cause = options.cause;
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      setupAction: this.setupAction,
      details: this.details,
    };
  }
}

function asOpenCodeError(error, fallbackCode = 'OPENCODE_FAILED') {
  if (error instanceof OpenCodeServiceError) return error;
  return new OpenCodeServiceError(
    fallbackCode,
    error && error.message ? error.message : 'OpenCode request failed.',
    { cause: error }
  );
}

module.exports = {
  MAX_ERROR_MESSAGE_CHARS,
  OpenCodeServiceError,
  asOpenCodeError,
  boundedMessage,
};
