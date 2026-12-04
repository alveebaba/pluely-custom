'use strict';

const crypto = require('crypto');

const VISUAL_CUE_PATTERNS = Object.freeze([
  /\b(?:look|take a look)\s+at\s+(?:the|my|this)\s+(?:screen|code|problem|question|diagram)\b/i,
  /\b(?:review|inspect|debug|fix|explain)\s+(?:this|the)\s+(?:code|snippet|problem|diagram|screen)\b/i,
  /\b(?:solve|read)\s+(?:this|the)\s+(?:problem|question)\s+(?:shown|on (?:the|my) screen)\b/i,
  /\bwhat(?:'s| is)\s+wrong\s+(?:with\s+)?(?:this|here)\b/i,
  /\bwalk\s+me\s+through\s+(?:this|the)\s+(?:diagram|code|screen|problem)\b/i,
  /\b(?:shown|visible|displayed)\s+on\s+(?:the|my)\s+screen\b/i,
]);

function normalizeCueText(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findVisualCue(text) {
  const value = String(text || '');
  const patternIndex = VISUAL_CUE_PATTERNS.findIndex((pattern) => pattern.test(value));
  return patternIndex < 0 ? null : {
    patternIndex,
    normalizedText: normalizeCueText(value),
  };
}

function cueFingerprint(normalizedText) {
  return crypto.createHash('sha256').update(normalizedText).digest('hex').slice(0, 16);
}

class VisualCueDeduplicator {
  constructor(options = {}) {
    this._now = options.now || Date.now;
    this._ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : 30_000;
    this._recent = new Map();
  }

  claim(text) {
    const cue = findVisualCue(text);
    if (!cue) return { claimed: false, reason: 'no-visual-cue' };
    const fingerprint = cueFingerprint(cue.normalizedText);
    const now = this._now();
    for (const [key, timestamp] of this._recent) {
      if (now - timestamp >= this._ttlMs) this._recent.delete(key);
    }
    if (this._recent.has(fingerprint)) {
      return { claimed: false, reason: 'duplicate-visual-cue', fingerprint, cue };
    }
    this._recent.set(fingerprint, now);
    return { claimed: true, fingerprint, cue };
  }

  release(fingerprint) {
    if (fingerprint) this._recent.delete(fingerprint);
  }

  clear() {
    this._recent.clear();
  }
}

class CaptureActionController {
  constructor(options = {}) {
    if (!options.captureTransaction) throw new TypeError('captureTransaction is required');
    this._transaction = options.captureTransaction;
    this._deduplicator = options.deduplicator || new VisualCueDeduplicator();
    this._onCapture = options.onCapture || null;
    this._onError = options.onError || null;
  }

  async captureManual(context = {}) {
    return this._capture({
      ...context,
      reason: context.reason || 'manual-coding-problem',
      trigger: 'manual',
    });
  }

  async captureForFinalizedSpeech(event = {}) {
    if (event.finalized === false) return { triggered: false, reason: 'not-finalized' };
    if (event.source && event.source !== 'Interviewer') {
      return { triggered: false, reason: 'not-interviewer' };
    }
    const claim = this._deduplicator.claim(event.text);
    if (!claim.claimed) return { triggered: false, reason: claim.reason, fingerprint: claim.fingerprint };

    try {
      const result = await this._capture({
        ...event,
        reason: 'interviewer-visual-cue',
        trigger: 'visual-cue',
        cueFingerprint: claim.fingerprint,
        cuePatternIndex: claim.cue.patternIndex,
      });
      return { triggered: true, fingerprint: claim.fingerprint, capture: result };
    } catch (error) {
      // A failed screenshot must not suppress a retry of the same cue.
      this._deduplicator.release(claim.fingerprint);
      throw error;
    }
  }

  async _capture(context) {
    try {
      const result = await this._transaction.run(context);
      if (this._onCapture) await this._onCapture(result, context);
      return result;
    } catch (error) {
      if (this._onError) await this._onError(error, context);
      throw error;
    }
  }
}

function createCaptureActionInterfaces(controller) {
  if (!controller) throw new TypeError('A CaptureActionController is required');
  return Object.freeze({
    manual: (context) => controller.captureManual(context),
    finalizedInterviewerSpeech: (event) => controller.captureForFinalizedSpeech({
      ...event,
      source: 'Interviewer',
      finalized: true,
    }),
  });
}

module.exports = {
  CaptureActionController,
  VISUAL_CUE_PATTERNS,
  VisualCueDeduplicator,
  createCaptureActionInterfaces,
  cueFingerprint,
  findVisualCue,
  normalizeCueText,
};
