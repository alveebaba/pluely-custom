'use strict';

class CodexServiceError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'CodexServiceError';
    this.code = code;
    this.retryable = Boolean(options.retryable);
    this.setupAction = options.setupAction || null;
    this.details = options.details || null;
    if (options.cause) {
      this.cause = options.cause;
    }
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      setupAction: this.setupAction,
      details: this.details
    };
  }
}

function asCodexError(error, fallbackCode = 'CODEX_FAILED') {
  if (error instanceof CodexServiceError) {
    return error;
  }

  return new CodexServiceError(
    fallbackCode,
    error && error.message ? error.message : 'Codex request failed.',
    { cause: error }
  );
}

module.exports = {
  CodexServiceError,
  asCodexError
};
