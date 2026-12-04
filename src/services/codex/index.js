'use strict';

const { CodexService } = require('./codex.service');
const { CodexServiceError } = require('./errors');
const { CodexJsonlParser } = require('./jsonl-parser');
const { PromptBuilder, defaultProfileDir } = require('./prompt-builder');

function createCodexService(options = {}) {
  return new CodexService(options);
}

module.exports = {
  CodexJsonlParser,
  CodexService,
  CodexServiceError,
  PromptBuilder,
  createCodexService,
  defaultProfileDir
};
