const { EventEmitter } = require("events");

const { classifySpokenTurn, isIncompleteQuestion, isIncompleteFollowUp, FILLER_ONLY } = require('./spoken-question');
const VISUAL_CUE = /\b(?:look at|on (?:the|your) screen|shown on (?:the|your) screen|(?:review|debug|fix|inspect|check) (?:this|the) (?:existing |current |already implemented )?(?:code|function|implementation|solution)|find (?:a |the )?bug in (?:this|the) (?:code|function|implementation)|why (?:does|is) this (?:code|function|implementation)|solve (?:this|the) problem|problem shown|what(?:'s| is) wrong here|walk me through (?:this|the) (?:diagram|code)|diagram (?:here|shown)|see (?:this|the) (?:code|problem|diagram))\b/i;

class QuestionTrigger extends EventEmitter {
  constructor({ pauseMs = 1000, duplicateWindowMs = 2 * 60 * 1000 } = {}) {
    super();
    this.pauseMs = pauseMs;
    this.duplicateWindowMs = duplicateWindowMs;
    this.pending = [];
    this.timer = null;
    this.activeQuestion = null;
    this.recent = new Map();
    this.hasContext = false;
    this.turn = 0;
    this.lastSpeaker = null;
    this.pendingAt = 0;
  }

  ingest(event, { hasContext = this.hasContext } = {}) {
    if (!event || event.finalized === false) {
      return false;
    }
    this.hasContext = hasContext;
    const text = this._clean(event.text);
    if (!text || FILLER_ONLY.test(text)) {
      return false;
    }
    const source = this._source(event);
    if (source === 'You') {
      if (this.pending.length && isIncompleteFollowUp(this.pending.join(' '))) this.pending = [];
      if (text.split(/\s+/).length >= 3 && this.lastSpeaker !== 'You') this.turn += 1;
      this.lastSpeaker = 'You';
      return false;
    }
    if (source !== 'Interviewer') return false;
    this.lastSpeaker = source;
    if (Date.now() - this.pendingAt > 8000) this.pending = [];

    this.pending.push(text);
    this.pendingAt = Date.now();
    this._armTimer();
    return true;
  }

  flush({ manual = false, screenshot = false } = {}) {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    const question = this._clean(this.pending.join(" "));
    this.pending = [];
    if (!question) {
      return null;
    }
    const visualCue = VISUAL_CUE.test(question);
    const detected = classifySpokenTurn(question, { hasContext: this.hasContext });
    if (!manual && !detected) {
      // Keep only an unfinished question stem briefly, so the next finalized
      // speech segment can complete it. Ordinary statements stay in history.
      if (isIncompleteQuestion(question) || (this.hasContext && isIncompleteFollowUp(question))) this.pending = [question];
      this.emit('decision', { reason: this.pending.length ? 'incomplete-question' : 'not-a-question', textLength: question.length });
      return null;
    }

    const normalized = this.normalize(question);
    const now = Date.now();
    this._pruneRecent(now);
    const dedupeKey = `${this.turn}:${normalized}`;
    if (!manual && this.recent.has(dedupeKey)) {
      this.emit('decision', { reason: 'duplicate', textLength: question.length });
      return null;
    }

    const payload = {
      question,
      normalized,
      manual,
      target: 'overlay',
      questionSource: 'question',
      intent: manual ? 'answer' : 'spoken',
      conversationTurn: this.turn,
      detection: detected?.kind || 'visual',
      requiresScreenshot: Boolean(screenshot || visualCue),
      detectedAt: new Date(now).toISOString(),
    };
    this.activeQuestion = normalized;
    this.recent.set(dedupeKey, now);
    if (!manual) this.emit('decision', { reason: 'accepted', textLength: question.length, requiresScreenshot: payload.requiresScreenshot });
    this.emit("question", payload);
    return payload;
  }

  manual(question, { screenshot = false } = {}) {
    const clean = this._clean(question);
    if (clean) {
      this.pending = [clean];
    }
    return this.flush({ manual: true, screenshot });
  }

  complete(questionOrNormalized) {
    const normalized = this.normalize(questionOrNormalized || this.activeQuestion || "");
    if (!normalized || normalized === this.activeQuestion) {
      this.activeQuestion = null;
    }
  }

  reset() {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = null;
    this.pending = [];
    this.activeQuestion = null;
    this.recent.clear();
    this.hasContext = false;
    this.turn = 0;
    this.lastSpeaker = null;
    this.pendingAt = 0;
  }

  normalize(text) {
    return this._clean(text)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\b(?:please|kindly)\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  _source(event) {
    const value = String(event.source || event.label || "").toLowerCase();
    if (["interviewer", "system", "loopback", "render"].includes(value)) {
      return "Interviewer";
    }
    if (["you", "microphone", "mic", "capture"].includes(value)) {
      return "You";
    }
    return event.source || event.label;
  }

  _clean(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  _armTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.pauseMs);
  }

  _pruneRecent(now) {
    for (const [key, timestamp] of this.recent.entries()) {
      if (now - timestamp > this.duplicateWindowMs) {
        this.recent.delete(key);
      }
    }
  }
}

QuestionTrigger.isVisualCue = (text) => VISUAL_CUE.test(String(text || ""));
QuestionTrigger.looksLikeQuestion = (text, options) => Boolean(classifySpokenTurn(text, options));

module.exports = QuestionTrigger;
