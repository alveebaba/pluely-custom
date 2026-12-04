'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const InterviewCopilotController = require('../src/services/interview-copilot.controller');

const NOTICE = 'Answering from the transcript because this model cannot see the screen.';
const spokenVisualQuestion = () => ({
  question: 'Can you review this code?', normalized: 'can you review this code',
  manual: false, intent: 'spoken', questionSource: 'question', requiresScreenshot: true,
});
const noImages = () => Object.assign(new Error('This model is text-only.'), { code: 'MODEL_NO_IMAGES' });

function fixture({ capabilityError = noImages(), requestAnswer, legacy = false } = {}) {
  const sidecar = Object.assign(new EventEmitter(), { start() {}, stop() {}, shutdown() {} });
  const calls = { assert: [], requests: [], captures: [], disposals: [], deltas: [], errors: [], states: [] };
  const provider = {
    getRuntimeOptions: () => ({ provider: 'opencode', model: 'text-test' }),
    prepareRequest: async () => ({}),
    assertImageSupport: async (...args) => {
      calls.assert.push(args);
      if (capabilityError) throw capabilityError;
      return { supportsImages: true };
    },
    cancelCurrent() {},
  };
  provider[legacy ? 'ask' : 'requestAnswer'] = async request => {
    calls.requests.push(request);
    if (requestAnswer) return requestAnswer(request);
    (request.onText || request.onDelta)('Please paste ');
    (request.onText || request.onDelta)('the relevant code.');
    return { text: 'Please paste the relevant code.', imageAttached: Boolean(request.screenshotPath) };
  };
  const capture = {
    async captureActiveMonitor(options) { calls.captures.push(options); return { path: 'synthetic-image.png' }; },
    async dispose(image) { calls.disposals.push(image); },
  };
  const controller = new InterviewCopilotController({ sidecar, codex: provider, capture });
  controller.on('answer-delta', event => calls.deltas.push(event));
  controller.on('copilot-error', error => calls.errors.push(error));
  controller.on('question-state', state => calls.states.push(state));
  return { controller, sidecar, provider, calls };
}

test('automatic transcribed visual cue falls back to text with an honest streamed and saved notice', async () => {
  const { controller, sidecar, calls } = fixture();
  const oldScreen = { question: 'Previous task', answer: 'Old screen answer, not the current screen.' };
  controller.lastScreenContext = oldScreen;
  controller.startListening();
  const completed = once(controller, 'answer');
  sidecar.emit('transcript', { source: 'Interviewer', text: 'Can you review this code?', finalized: true });
  controller.trigger.flush();
  const [answer] = await completed;
  controller.stopListening();
  assert.equal(calls.requests.length, 1);
  assert.equal(calls.captures.length, 0);
  assert.equal(calls.disposals.length, 0);
  assert.equal(calls.errors.length, 0);
  assert.deepEqual(calls.assert, [['text-test', 'opencode']]);
  const request = calls.requests[0];
  assert.equal(request.model, 'text-test');
  assert.equal(request.provider, 'opencode');
  assert.equal(request.screenshotPath, null);
  assert.equal(request.screenContext, null);
  assert.match(request.question, /^Can you review this code\?/);
  assert.match(request.question, /Do not guess about unseen code/);
  assert.match(request.question, /text to be pasted or for an image-capable model/);
  assert.equal(answer.question.question, 'Can you review this code?');
  assert.equal(answer.question.requiresScreenshot, false);
  assert.equal(answer.question.screenUnavailable, true);
  assert.equal(answer.screenUnavailable, true);
  assert.equal(answer.imageAttached, false);
  assert.equal(answer.text, `${NOTICE}\n\nPlease paste the relevant code.`);
  assert.equal(calls.deltas.map(event => event.delta).join(''), answer.text);
  assert.equal(calls.deltas.filter(event => event.delta.includes(NOTICE)).length, 1);
  assert.equal(controller.conversationHistory.at(-1).text, answer.text);
  assert.equal(controller.conversationHistory[0].text, 'Can you review this code?');
  assert.equal(controller.lastScreenContext, oldScreen);
  assert.equal(calls.states.some(state => state.phase === 'capturing'), false);
  assert.equal(controller.answerInFlight, null);
});

test('image-capable automatic questions still capture and dispose normally', async () => {
  const { controller, calls } = fixture({ capabilityError: null });
  const question = spokenVisualQuestion();
  const answer = await controller.answer(question);
  assert.equal(calls.captures.length, 1);
  assert.equal(calls.captures[0].reason, 'visual-cue');
  assert.equal(calls.disposals.length, 1);
  assert.equal(calls.requests[0].screenshotPath, 'synthetic-image.png');
  assert.equal(calls.requests[0].question, question.question);
  assert.equal(answer.text, 'Please paste the relevant code.');
  assert.equal(answer.screenUnavailable, undefined);
  assert.equal(controller.lastScreenContext.answer, answer.text);
});

test('explicit screenshot action still rejects a text-only model', async () => {
  const { controller, calls } = fixture();
  await assert.rejects(controller.captureCurrentProblem({ newTask: true }), error => error.code === 'MODEL_NO_IMAGES');
  assert.equal(calls.requests.length, 0);
  assert.equal(calls.captures.length, 0);
  assert.equal(calls.errors.length, 1);
  assert.equal(controller.answerInFlight, null);
});

test('manual questions and screen-sourced questions never silently degrade', async () => {
  for (const update of [{ manual: true }, { questionSource: 'screen' }, { intent: 'solve-screen' }]) {
    const { controller, calls } = fixture();
    await assert.rejects(controller.answer({ ...spokenVisualQuestion(), ...update }), error => error.code === 'MODEL_NO_IMAGES');
    assert.equal(calls.requests.length, 0);
    assert.equal(calls.captures.length, 0);
  }
});

test('network/authentication capability errors still fail rather than fallback', async () => {
  const failure = Object.assign(new Error('Synthetic authentication failure'), { code: 'OPENCODE_UNAUTHORIZED' });
  const { controller, calls } = fixture({ capabilityError: failure });
  await assert.rejects(controller.answer(spokenVisualQuestion()), error => error === failure);
  assert.equal(calls.requests.length, 0);
  assert.equal(calls.captures.length, 0);
  assert.equal(calls.errors[0], failure);
});

test('ordinary text questions bypass image checks and gain no fallback notice', async () => {
  const { controller, calls } = fixture();
  const answer = await controller.answer({ ...spokenVisualQuestion(), question: 'What is a queue?', requiresScreenshot: false });
  assert.equal(calls.assert.length, 0);
  assert.equal(calls.captures.length, 0);
  assert.equal(calls.requests[0].question, 'What is a queue?');
  assert.equal(answer.text, 'Please paste the relevant code.');
  assert.equal(answer.screenUnavailable, undefined);
});

test('cancellation while awaiting image capability sends neither inference nor fallback notice', async () => {
  const { controller, provider, calls } = fixture();
  let rejectCapability;
  provider.assertImageSupport = () => new Promise((_, reject) => { rejectCapability = reject; });
  const answering = controller.answer(spokenVisualQuestion());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(controller.cancelQuestion(controller.answerInFlight.jobId), true);
  rejectCapability(noImages());
  assert.equal(await answering, null);
  assert.equal(calls.requests.length, 0);
  assert.equal(calls.captures.length, 0);
  assert.equal(calls.deltas.length, 0);
  assert.equal(calls.errors.length, 0);
  assert.equal(controller.answerInFlight, null);
});

test('legacy ask and response-only results retain the transcript-only notice without changing source text', async () => {
  const { controller, calls } = fixture({ legacy: true, requestAnswer: async request => {
    request.onDelta('Please paste the diagram labels.');
    return { response: 'Please paste the diagram labels.' };
  } });
  const question = spokenVisualQuestion();
  const answer = await controller.answer(question);
  assert.equal(answer.text, `${NOTICE}\n\nPlease paste the diagram labels.`);
  assert.equal(question.question, 'Can you review this code?');
  assert.equal(question.requiresScreenshot, true);
  assert.equal(calls.deltas.map(event => event.delta).join(''), answer.text);
});

test('a later automatic question drains normally after a transcript-only fallback', async () => {
  let finishFirst;
  let requestCount = 0;
  const { controller, calls } = fixture({ requestAnswer: async request => {
    if (++requestCount === 1) return new Promise(resolve => { finishFirst = resolve; });
    request.onText('Please paste the function.');
    return { text: 'Please paste the function.' };
  } });
  controller.listening = true;
  const first = controller.answer(spokenVisualQuestion());
  await new Promise(resolve => setImmediate(resolve));
  const nextQuestion = { ...spokenVisualQuestion(), question: 'Can you review this function?', normalized: 'review this function' };
  assert.equal(await controller.answer(nextQuestion), null);
  assert.equal(controller.pendingAutomatic.question, nextQuestion.question);
  finishFirst({ text: 'Please paste the code.' });
  await first;
  const [nextAnswer] = await once(controller, 'answer');
  controller.stopListening();
  assert.equal(calls.requests.length, 2);
  assert.equal(calls.captures.length, 0);
  assert.equal(nextAnswer.question.question, nextQuestion.question);
  assert.equal(nextAnswer.text, `${NOTICE}\n\nPlease paste the function.`);
  assert.equal(controller.pendingAutomatic, null);
  assert.equal(controller.answerInFlight, null);
});

test('explicit screenshot added during fallback still becomes an explicit screen request', async () => {
  let finishAnswer;
  const { controller, calls } = fixture({ requestAnswer: async () => new Promise(resolve => { finishAnswer = resolve; }) });
  const automatic = controller.answer(spokenVisualQuestion());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(controller.answerInFlight.requiresScreenshot, false);
  assert.equal(await controller.captureCurrentProblem(), null);
  assert.equal(controller.pendingManual.manual, true);
  assert.equal(controller.pendingManual.requiresScreenshot, true);
  assert.equal(controller.pendingManual.attachedToQuestion, true);
  const failedScreenshot = once(controller, 'copilot-error');
  finishAnswer({ text: 'The cancelled text-only answer.' });
  assert.equal(await automatic, null);
  const [error] = await failedScreenshot;
  assert.equal(error.code, 'MODEL_NO_IMAGES');
  assert.equal(error.question.manual, true);
  assert.equal(error.question.requiresScreenshot, true);
  assert.equal(calls.requests.length, 1);
  assert.equal(calls.captures.length, 0);
  assert.equal(controller.pendingManual, null);
  assert.equal(controller.answerInFlight, null);
});
