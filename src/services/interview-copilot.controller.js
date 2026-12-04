const { EventEmitter } = require("events");
const { randomUUID } = require('node:crypto');
const TranscriptBuffer = require("./transcript-buffer.service");
const QuestionTrigger = require("./question-trigger.service");
const { createFollowUp } = require('./chat-follow-ups');
const { SCREEN_QUESTION_PROMPT, SOLVE_SCREEN_PROMPT } = require('../core/current-question-policy');
const AnswerPresentation = require('../core/answer-presentation');
const { useFollowUpProfile } = require('./follow-up-policy');
const TRANSCRIPT_ONLY_NOTICE = 'Answering from the transcript because this model cannot see the screen.';

class InterviewCopilotController extends EventEmitter {
  constructor({ sidecar, codex, capture, transcript, trigger, contextAssembler = null, getProgrammingLanguage = null, logger = null } = {}) {
    super();
    this.sidecar = sidecar;
    this.codex = codex;
    this.capture = capture;
    this.contextAssembler = contextAssembler;
    this.transcript = transcript || new TranscriptBuffer();
    this.trigger = trigger || new QuestionTrigger();
    this.getProgrammingLanguage = typeof getProgrammingLanguage === "function"
      ? getProgrammingLanguage
      : () => null;
    this.logger = logger;
    this.listening = false;
    this.autoAnswerEnabled = true;
    this.answerInFlight = null;
    this.pendingManual = null;
    this.pendingAutomatic = null;
    this._answerEpoch = 0;
    this._bound = false;
    this.conversationHistory = [];
    this.lastScreenContext = null;
    this.sessionId = null;
    this.sessionPrep = null;
    this.sessionBackground = null;
    this.sessionTransition = false;
    this.questionSequence = 0;
    this.questionRunId = randomUUID();
  }

  bind() {
    if (this._bound) return;
    this._bound = true;
    this.sidecar.on("transcript", (event) => this._handleTranscript(event));
    this.sidecar.on("status", (event) => this.emit("status", event));
    this.sidecar.on('warning', (event) => {
      this._log('warn', 'Audio segment skipped', { code: event.code, source: event.source, listening: this.listening });
      if (this.listening) this.emit('status', {
        type: 'status', event: 'audio-segment-skipped', recoverable: true,
        message: 'Listening continues. A short section of audio could not be transcribed.',
      });
    });
    this.sidecar.on("service-error", (error) => {
      this._resetAutomaticQuestions();
      if (this.listening) {
        this.listening = false;
        this.emit("listening", { active: false, reason: "sidecar-error" });
      }
      this._emitError(error);
    });
    this.sidecar.on("exit", (event) => {
      this._resetAutomaticQuestions();
      this.listening = false;
      this.emit("listening", { active: false, reason: "sidecar-exit", ...event });
    });
    this.trigger.on("question", (question) => {
      if (this.listening && this.autoAnswerEnabled && !question.manual) {
        this.answer(question).catch(() => {});
      }
    });
    this.trigger.on('decision', (decision) => this._log('info', 'Automatic question check', {
      ...decision, listening: this.listening, answering: Boolean(this.answerInFlight),
    }));
  }

  async preflight() {
    this.bind();
    const audio = this.sidecar.preflight();
    const codex = await this.codex.preflight();
    const codexErrors = codex.errors || (!codex.ok && codex.setupMessage ? [codex.setupMessage] : []);
    const errors = [...(audio.errors || []), ...codexErrors];
    const result = { ok: Boolean(audio.ok && codex.ok), audio, codex, errors };
    this.emit("preflight", result);
    return result;
  }

  startListening() {
    if (this.sessionTransition) throw new Error('Please wait for the interview session to finish opening.');
    this.bind();
    if (this.listening) return;
    this.sidecar.start();
    this.listening = true;
    this.emit("listening", { active: true });
  }

  stopListening() {
    this._resetAutomaticQuestions();
    if (!this.listening) return;
    this.listening = false;
    this.sidecar.stop();
    this.emit("listening", { active: false });
  }

  toggleListening() {
    if (this.listening) this.stopListening();
    else this.startListening();
    return this.listening;
  }

  setAutoAnswerEnabled(enabled) {
    this.autoAnswerEnabled = Boolean(enabled);
    if (!this.autoAnswerEnabled) this._resetAutomaticQuestions();
    return this.autoAnswerEnabled;
  }

  answerCurrent({ screenshot = false, newTask = false } = {}) {
    if (screenshot && !newTask) {
      if (this.listening && this.autoAnswerEnabled) this.trigger.flush();
      const current = this.pendingAutomatic || this.pendingManual || this.answerInFlight;
      if (current && current.questionSource !== 'screen' && current.target !== 'chat') {
        if (current.requiresScreenshot) { this.emit('question-state', { question: current, phase: this.answerInFlight?.jobId === current.jobId ? 'answering' : 'queued' }); return Promise.resolve(null); }
        const enriched = { ...current, jobId: undefined, finished: undefined, manual: true, remembered: true,
          requiresScreenshot: true, questionSource: 'question', label: current.question, attachedToQuestion: true };
        if (this.answerInFlight) {
          this.emit('question-state', { question: this.answerInFlight, phase: 'replaced' });
          this._answerEpoch += 1;
          this.codex?.cancelCurrent?.('Adding a screenshot to the current question.');
        }
        return this.answer(enriched);
      }
      if (current?.requiresScreenshot) return Promise.resolve(null);
    }
    const interviewerEntries = this.transcript
      .recent()
      .filter((entry) => entry.source === "Interviewer");
    // A fresh screen can contain a new follow-up while the last transcribed
    // question still refers to the original exercise. Keep that older question
    // in transcript context; do not promote it to the current screenshot task.
    const latest = screenshot ? (newTask ? SOLVE_SCREEN_PROMPT : SCREEN_QUESTION_PROMPT) : interviewerEntries.length
      ? interviewerEntries[interviewerEntries.length - 1].text
      : "Answer the current interviewer question.";
    const payload = this.trigger.manual(latest, { screenshot });
    if (!payload) return Promise.resolve(null);
    payload.questionSource = screenshot ? 'screen' : 'question';
    if (screenshot) { payload.intent = newTask ? 'solve-screen' : 'screen'; payload.label = newTask ? 'Solve screen problem' : 'Answer the current screen question'; }
    if (newTask && this.answerInFlight) {
      this.emit('question-state', { question: this.answerInFlight, phase: 'replaced' });
      this._answerEpoch += 1; this.codex?.cancelCurrent?.('Prioritizing Solve screen problem.');
    }
    return this.answer(payload);
  }

  captureCurrentProblem(options = {}) {
    return this.answerCurrent({ ...options, screenshot: true });
  }

  requestFollowUp(action, text = '') {
    if (!text.trim() && action === 'screen') return this.captureCurrentProblem();
    if (!text.trim() && action === 'say') {
      const current = this.pendingAutomatic || this.pendingManual || this.answerInFlight;
      if (current) { this.emit('question-state', { question: current, phase: current === this.answerInFlight ? 'answering' : 'queued' }); return Promise.resolve(null); }
    }
    const followUp = createFollowUp(action, text);
    // Explicit actions decide whether to capture. Merely mentioning an older
    // screen in a recap must not trigger a fresh capture.
    return this.answer({ ...followUp, manual: true, target: 'overlay',
      normalized: this.trigger.normalize(`${action} ${followUp.question}`) });
  }

  rememberConversation(source, text, timestamp = new Date().toISOString(), kind = 'message') {
    if (typeof text !== 'string' || !text.trim()) return;
    this.conversationHistory.push({ source, text: text.slice(0, 6000), timestamp });
    let chars = this.conversationHistory.reduce((sum, entry) => sum + entry.text.length, 0);
    while (this.conversationHistory.length > 160 || chars > 30000) {
      chars -= this.conversationHistory.shift().text.length;
    }
    this.emit('conversation-entry', { source, text, timestamp, kind, sessionId: this.sessionId });
  }

  async answer(question) {
    if (!question || !question.question) return null;
    question = { ...question, target: AnswerPresentation.target(question) };
    if (this.sessionTransition) throw new Error('Please wait for the interview session to finish opening.');
    if (question.sessionId && question.sessionId !== this.sessionId) return null;
    if (this.sessionId) question = { ...question, sessionId: this.sessionId };
    if (!question.jobId) question = { ...question, jobId: `question-${this.sessionId || 'local'}-${this.questionRunId}-${++this.questionSequence}` };
    if (question.manual && !question.remembered) {
      this.rememberConversation('You', question.label || question.question);
      question = { ...question, remembered: true };
    }
    if (this.answerInFlight) {
      if (question.manual && (question.requiresScreenshot || question.normalized !== this.answerInFlight.normalized)) {
        if (this.pendingManual) this.emit('question-state', { question: this.pendingManual, phase: 'replaced' });
        if (this.pendingAutomatic) this.emit('question-state', { question: this.pendingAutomatic, phase: 'replaced' });
        this.pendingManual = question;
        this.pendingAutomatic = null; // An explicit action supersedes an older queued ask.
        this.emit('question-state', { question, phase: 'queued' });
      } else if (!question.manual && (question.normalized !== this.answerInFlight.normalized ||
        question.conversationTurn !== this.answerInFlight.conversationTurn)) {
        // Prefer the interviewer's latest ask rather than replaying a backlog.
        // Build its context after the current answer completes.
        if (this.pendingAutomatic) this.emit('question-state', { question: this.pendingAutomatic, phase: 'replaced' });
        this.pendingAutomatic = question;
        this.emit('question-state', { question, phase: 'queued' });
      }
      return null;
    }

    const activeAnswer = { ...question, epoch: this._answerEpoch };
    let finishActive;
    activeAnswer.finished = new Promise(resolve => { finishActive = resolve; });
    const runtimeAtStart = this.codex.getRuntimeOptions?.({ followUp: useFollowUpProfile(question, this.conversationHistory), solveScreen: question.intent === 'solve-screen' }) || {};
    const modelAtStart = runtimeAtStart.model ?? (typeof this.codex.model === 'string' ? this.codex.model : undefined);
    this.answerInFlight = activeAnswer;
    this.emit('question-state', { question, phase: 'heard', profile: runtimeAtStart.profile,
      provider: runtimeAtStart.provider, model: modelAtStart, reasoningEffort: runtimeAtStart.reasoningEffort });
    const conversationContext = this.conversationHistory.map(entry => ({ ...entry }));
    const answerEpoch = this._answerEpoch;
    let screenshot = null;
    let diagnosticCapture = null;
    let screenUnavailable = false;
    let transcriptNoticeSent = false;
    try {
      this.emit("answer-start", question);
      const contextWork = this.contextAssembler?.assemble({ question: question.question, conversationContext,
        session: this.sessionPrep, background: this.sessionBackground });
      const readinessWork = this.codex.prepareRequest?.({ ...runtimeAtStart, model: modelAtStart });
      let context;
      if (contextWork || readinessWork) {
        const preparation = await Promise.allSettled([contextWork, readinessWork]);
        const failure = preparation.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        context = preparation[0].value;
      }
      if (answerEpoch !== this._answerEpoch) return null;
      if (context) this.emit('answer-context', { ...context, question });
      if (context?.clarification && !question.requiresScreenshot) {
        const result = { text: context.clarification, sources: [], contextLabel: context.label, contextNotices: context.notices, question };
        this.rememberConversation('Assistant', result.text); this.emit('answer', result); return result;
      }
      if (question.requiresScreenshot) {
        if (typeof this.codex.assertImageSupport === 'function') {
          try {
            await this.codex.assertImageSupport(modelAtStart, runtimeAtStart.provider);
          } catch (error) {
            // Only an automatic spoken visual cue can degrade to text. An
            // explicit screen action must still explain its model mismatch.
            if (error.code !== 'MODEL_NO_IMAGES' || question.manual !== false ||
                question.intent !== 'spoken' || question.questionSource !== 'question') throw error;
            screenUnavailable = true;
          }
        }
        if (answerEpoch !== this._answerEpoch) return null;
        if (screenUnavailable) {
          // Keep the original spoken question intact in history and source
          // metadata. Only the inference prompt receives the limitation note.
          question = { ...question, requiresScreenshot: false, screenUnavailable: true };
          activeAnswer.requiresScreenshot = false;
          activeAnswer.screenUnavailable = true;
        } else {
          this.emit('question-state', { question, phase: 'capturing' });
          screenshot = await this.capture.captureActiveMonitor({ reason: question.manual ? "manual" : "visual-cue" });
          this.emit("capture", screenshot);
          diagnosticCapture = this.diagnostics?.capture(screenshot, question);
        }
      }

      const request = {
        jobId: question.jobId,
        sessionId: question.sessionId,
        provider: runtimeAtStart.provider,
        context,
        model: modelAtStart,
        reasoningEffort: runtimeAtStart.reasoningEffort,
        speed: runtimeAtStart.speed,
        question: screenUnavailable
          ? `${question.question}\n\nScreen context is unavailable because the selected model is text-only. Answer using only the transcript and supplied text. Do not guess about unseen code, diagrams, or screen contents. If the answer needs those details, ask for the relevant text to be pasted or for an image-capable model.`
          : question.question,
        transcript: this.transcript.recent(),
        conversationContext,
        screenContext: question.requiresScreenshot || screenUnavailable ? null : this.lastScreenContext,
        intent: question.intent || 'answer',
        questionSource: question.questionSource || 'question',
        screenshotPath: screenshot && (screenshot.path || screenshot.imagePath),
        programmingLanguage: this.getProgrammingLanguage(),
        onText: (delta) => {
          if (answerEpoch === this._answerEpoch) {
            if (screenUnavailable && !transcriptNoticeSent && delta) {
              transcriptNoticeSent = true;
              this.emit('answer-delta', { delta: `${TRANSCRIPT_ONLY_NOTICE}\n\n`, question });
            }
            this.emit("answer-delta", { delta, question });
          }
        },
      };
      this.emit('question-state', { question, phase: 'answering', provider: runtimeAtStart.provider,
        model: modelAtStart, reasoningEffort: runtimeAtStart.reasoningEffort });
      let result = typeof this.codex.requestAnswer === "function"
        ? await this.codex.requestAnswer(request)
        : await this.codex.ask({
          ...request,
          imagePath: request.screenshotPath,
          onDelta: request.onText,
        });
      if (answerEpoch !== this._answerEpoch) return null;
      if (screenUnavailable) {
        result = { ...result, text: `${TRANSCRIPT_ONLY_NOTICE}\n\n${result.text || result.response || ''}`,
          screenUnavailable: true };
      }
      if (question.requiresScreenshot) {
        const text = result.text || result.response || '';
        if (text.trim()) this.lastScreenContext = { question: question.question, answer: text.slice(0, 14000) };
      }
      this.rememberConversation('Assistant', result.text || result.response || '');
      this.emit("answer", { ...result, question });
      return result;
    } catch (error) {
      if (answerEpoch !== this._answerEpoch) return null;
      error.question = question;
      this._emitError(error);
      throw error;
    } finally {
      if (answerEpoch !== this._answerEpoch) this.emit('answer-cancelled', question);
      if (diagnosticCapture) await diagnosticCapture;
      if (screenshot && this.capture && typeof this.capture.dispose === "function") {
        try {
          await this.capture.dispose(screenshot);
        } catch (cleanupError) {
          this._log("warn", "Temporary screenshot cleanup failed", { error: cleanupError.message });
        }
      }
      this.trigger.complete(question.normalized);
      if (this.answerInFlight === activeAnswer) {
        this.answerInFlight = null;
        this._drainPending(this._answerEpoch);
      }
      finishActive();
    }
  }

  cancelQuestion(id) {
    for (const key of ['pendingManual', 'pendingAutomatic']) {
      if (this[key]?.jobId === id) { this.emit('question-state', { question: this[key], phase: 'cancelled' }); this[key] = null; return true; }
    }
    if (this.answerInFlight?.jobId !== id) return false;
    this.emit('question-state', { question: this.answerInFlight, phase: 'cancelled' });
    this._answerEpoch += 1; this.codex?.cancelCurrent?.('Cancelled this question.'); return true;
  }

  clear() {
    this.contextAssembler?.resetSession();
    this.conversationHistory = [];
    this.lastScreenContext = null;
    this.transcript.clear();
    if (this.sessionPrep) this.sessionPrep = { ...this.sessionPrep, chatBackground: '' };
    this._answerEpoch += 1;
    this.trigger.reset();
    this.pendingManual = null;
    this.pendingAutomatic = null;
    if (this.codex && typeof this.codex.cancelCurrent === "function") {
      this.codex.cancelCurrent("Cleared by user.");
    } else if (this.codex && typeof this.codex.cancel === "function") {
      this.codex.cancel();
    }
    this.emit("clear");
  }

  beginSessionTransition() {
    this.sessionTransition = true;
    this.stopListening();
    this._answerEpoch += 1;
    this.pendingManual = this.pendingAutomatic = null;
    this.trigger.reset();
    this.codex?.cancelCurrent?.('Switched interview sessions.');
    return this.answerInFlight?.finished || Promise.resolve();
  }

  restoreSession(doc, background) {
    this.sessionId = doc.id;
    this.sessionPrep = { id: doc.id, title: doc.title, company: doc.company, role: doc.role, mode: doc.mode || 'prep', chatBackground: doc.chatBackground || '',
      interviewDate: doc.interviewDate, jobDescription: doc.jobDescription, notes: doc.notes };
    this.sessionBackground = background;
    this.conversationHistory = [];
    this.transcript.clear();
    this.trigger.reset();
    for (const message of doc.messages) {
      if (!['You', 'Interviewer', 'Assistant'].includes(message.source)) continue;
      this.conversationHistory.push({ source: message.source, text: message.text.slice(0, 6000), timestamp: message.timestamp });
      if (message.kind === 'transcript') this.transcript.add(message);
    }
    let chars = this.conversationHistory.reduce((sum, entry) => sum + entry.text.length, 0);
    while (this.conversationHistory.length > 160 || chars > 30000) chars -= this.conversationHistory.shift().text.length;
    this.lastScreenContext = doc.lastScreenContext || null;
    this.contextAssembler?.resetSession();
    this.sessionTransition = false;
  }

  shutdown() {
    this.autoAnswerEnabled = false;
    this.stopListening();
    this.sidecar.shutdown();
    this._answerEpoch += 1;
    this.pendingManual = this.pendingAutomatic = null;
    this.trigger.reset();
    this.codex?.cancelCurrent?.('Application closed.');
  }

  _handleTranscript(event) {
    const hasContext = Boolean(this.lastScreenContext || this.conversationHistory.length);
    const entry = this.transcript.add(event);
    if (!entry) return;
    const normalizedEvent = { ...entry, finalized: event.finalized !== false, sessionId: this.sessionId };
    if (normalizedEvent.finalized) this.rememberConversation(entry.source, entry.text, entry.timestamp, 'transcript');
    this.emit("transcript", normalizedEvent);
    if (this.listening && this.autoAnswerEnabled) this.trigger.ingest(normalizedEvent, { hasContext });
    else if (normalizedEvent.finalized && entry.source === 'Interviewer') this._log('info', 'Automatic question check', {
      reason: this.listening ? 'automatic-answers-disabled' : 'listening-stopped', textLength: entry.text.length,
    });
  }

  _resetAutomaticQuestions() {
    this.trigger.reset();
    if (this.pendingAutomatic) this.emit('question-state', { question: this.pendingAutomatic, phase: 'cancelled' });
    this.pendingAutomatic = null;
  }

  _drainPending(epoch) {
    // Read the queues only when scheduled work starts: Clear, Stop, a newer
    // manual action, or another active request may have intervened.
    setImmediate(() => {
      if (epoch !== this._answerEpoch || this.answerInFlight || this.sessionTransition) return;
      let queued = this.pendingManual;
      this.pendingManual = null;
      if (!queued) {
        queued = this.listening && this.autoAnswerEnabled ? this.pendingAutomatic : null;
        this.pendingAutomatic = null;
      }
      if (queued) this.answer(queued).catch(() => {});
    });
  }

  _emitError(error) {
    const normalized = error instanceof Error ? error : new Error(String(error));
    this._log("error", "Interview copilot error", { error: normalized.message });
    this.emit("copilot-error", normalized);
  }

  _log(level, message, metadata) {
    if (this.logger && typeof this.logger[level] === "function") {
      this.logger[level](message, metadata);
    }
  }
}

module.exports = InterviewCopilotController;
