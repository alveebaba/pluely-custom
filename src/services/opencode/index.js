'use strict';

const { OpenCodeService } = require('./opencode.service');
const { OpenCodeServiceError } = require('./errors');
const {
  DEFAULT_OPEN_CODE_MODEL,
  MODEL_DEFINITIONS,
  OPEN_CODE_PROTOCOLS,
  OPENCODE_MODEL_PROTOCOLS,
  normalizeCatalogModel,
  normalizeOpenCodeModel,
  protocolForModel,
} = require('./model-catalog');
const { SseParser } = require('./sse-parser');

function createOpenCodeService(options = {}) {
  return new OpenCodeService(options);
}

module.exports = {
  DEFAULT_OPEN_CODE_MODEL,
  MODEL_DEFINITIONS,
  OPEN_CODE_PROTOCOLS,
  OPENCODE_MODEL_PROTOCOLS,
  OpenCodeService,
  OpenCodeServiceError,
  SseParser,
  createOpenCodeService,
  normalizeCatalogModel,
  normalizeOpenCodeModel,
  protocolForModel,
};
