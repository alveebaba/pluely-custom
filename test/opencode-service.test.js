'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  DEFAULT_OPEN_CODE_MODEL,
  OPEN_CODE_PROTOCOLS,
  OpenCodeService,
  SseParser,
  normalizeOpenCodeModel,
  protocolForModel,
} = require('../src/services/opencode');

const promptBuilder = {
  async build(options) {
    return `PROMPT:${options.question || 'screen'}`;
  },
};

async function listen(handler) {
  const server = http.createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch(error => {
      response.statusCode = 500;
      response.end(JSON.stringify({ error: { message: error.message } }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/inference/go/openai/v1/`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendJson(response, value, statusCode = 200) {
  response.writeHead(statusCode, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

function goConfig(request, models) {
  const origin = `http://${request.headers.host}`;
  return { providers: {
    opencode: { package: 'aisdk:@ai-sdk/openai', settings: { baseURL: `${origin}/inference/openai/v1` },
      models: { 'payg-only': { name: 'Do not use' } } },
    'opencode-go': {
      package: 'aisdk:@ai-sdk/openai-compatible',
      settings: { baseURL: `${origin}/inference/go/openai/v1`, apiKey: '{env:OPENCODE_API_KEY}' },
      headers: { 'x-opencode-org-id': 'fixture workspace', 'x-untrusted-header': 'never-forward' },
      models: Object.fromEntries(models.map(item => {
        const protocol = protocolForModel(item.id);
        return [item.id, {
          capabilities: { input: item.inputModalities || (item.id === 'deepseek-v4-flash-vision-exp' ? ['text', 'image'] : ['text']) },
          ...(protocol === OPEN_CODE_PROTOCOLS.RESPONSES ? { package: 'aisdk:@ai-sdk/openai' } : {}),
          ...(protocol === OPEN_CODE_PROTOCOLS.MESSAGES ? { package: 'aisdk:@ai-sdk/anthropic',
            settings: { baseURL: `${origin}/inference/go/anthropic/v1` } } : {}),
          ...item,
        }];
      })),
    },
  } };
}

function createService(baseUrl, options = {}) {
  return new OpenCodeService({
    apiKey: 'go_test_secret',
    baseUrl,
    promptBuilder,
    requestTimeoutMs: 2000,
    probeTimeoutMs: 2000,
    ...options,
  });
}

test('normalizes provider-prefixed IDs and routes documented protocol families', () => {
  assert.equal(normalizeOpenCodeModel(' opencode-go/Kimi-K2.7-Code '), 'Kimi-K2.7-Code');
  assert.equal(normalizeOpenCodeModel('opencode-go/'), null);
  assert.equal(normalizeOpenCodeModel('bad model'), null);
  assert.equal(protocolForModel('gpt-6-luna'), OPEN_CODE_PROTOCOLS.RESPONSES);
  assert.equal(protocolForModel('claude-haiku-5-5'), OPEN_CODE_PROTOCOLS.MESSAGES);
  assert.equal(protocolForModel('claude-future-model'), OPEN_CODE_PROTOCOLS.MESSAGES);
  assert.equal(protocolForModel('qwen3.8-flash'), OPEN_CODE_PROTOCOLS.MESSAGES);
  assert.equal(protocolForModel('glm-5.3-flash'), OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS);
  assert.equal(protocolForModel('future-open-model'), OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS);
  const service = new OpenCodeService({ apiKey: '', promptBuilder });
  assert.equal(service.setModel(''), '');
  assert.equal(service.getRuntimeOptions().model, '');
});

test('startup speech URL shim cannot corrupt Go discovery, routing, or credential validation', async t => {
  const fixture = await listen(async (request, response) => {
    if (request.url === '/console/api/v2/config') {
      return sendJson(response, goConfig(request, [{ id: 'gpt-6-luna' }]));
    }
    assert.equal(request.url, '/inference/go/openai/v1/responses');
    assert.equal(request.headers.authorization, 'Bearer go_test_secret');
    return sendJson(response, { output_text: 'Ready after speech initialization' });
  });
  t.after(fixture.close);
  const originalURL = global.URL;
  // Match speech.service.js: even an official URL is reported as localhost.
  global.URL = class SpeechURL {
    constructor(value) {
      this.href = value;
      this.protocol = 'https:';
      this.hostname = 'localhost';
      this.pathname = '/';
      this.search = this.hash = '';
      this.origin = 'https://localhost';
    }
  };
  try {
    const official = new OpenCodeService({ apiKey: '', promptBuilder });
    assert.equal(official.baseUrl.href, 'https://opencode.ai/inference/go/openai/v1/');
    assert.equal(official._configUrl.href, 'https://opencode.ai/console/api/v2/config');
    assert.throws(() => new OpenCodeService({
      apiKey: 'go_test_secret', baseUrl: 'https://other.example/inference/go/openai/v1/', promptBuilder,
    }), error => error.code === 'INVALID_BASE_URL');
    assert.throws(() => new OpenCodeService({
      env: { OPENCODE_GO_BASE_URL: fixture.baseUrl }, promptBuilder,
    }), error => error.code === 'INVALID_BASE_URL');
    const service = createService(fixture.baseUrl, { model: 'gpt-6-luna' });
    assert.equal((await service.preflight()).ok, true);
    const refreshed = await service.getModelCatalog({ force: true });
    assert.equal(refreshed.available, true);
    assert.equal(refreshed.models[0].model, 'gpt-6-luna');
    assert.equal((await service.requestText({ question: 'Synthetic startup test' })).text,
      'Ready after speech initialization');
  } finally {
    global.URL = originalURL;
  }
});

test('streams Chat Completions with an honest user agent and stable conversation session', async t => {
  const calls = [];
  const fixture = await listen(async (request, response) => {
    calls.push({ url: request.url, headers: request.headers });
    if (request.url === '/console/api/v2/config') {
      return sendJson(response, goConfig(request, [{ id: 'glm-5.3-flash' }, { id: DEFAULT_OPEN_CODE_MODEL }]));
    }
    assert.equal(request.url, '/inference/go/openai/v1/chat/completions');
    const body = await readJson(request);
    assert.equal(body.model, 'glm-5.3-flash');
    assert.equal(body.messages[0].content, 'PROMPT:Explain this logic');
    assert.equal(body.max_tokens, 4096);
    assert.deepEqual(body.stream_options, { include_usage: true });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"id":"chat-1","choices":[{"delta":{"content":"Hel"}}]}\n\n');
    response.write('data: {"id":"chat-1","choices":[{"delta":{"content":"lo"}}]}\n\n');
    response.write('data: [DONE]\n\n');
    response.end('data: {"choices":[],"cost":"0.001"}\n\n');
  });
  t.after(fixture.close);
  const service = createService(fixture.baseUrl, {
    model: 'glm-5.3-flash',
    userAgent: 'core-temp-helper-opencode-test/1.0',
  });
  const deltas = [];
  const callbackPayloads = [];
  const textEvents = [];
  service.on('text', payload => textEvents.push(payload));
  const first = await service.requestText({
    question: 'Explain this logic',
    sessionId: 'conversation-42',
    onText: (delta, payload) => { deltas.push(delta); callbackPayloads.push(payload); },
  });
  const second = await service.requestText({ question: 'Explain this logic', sessionId: 'conversation-42' });
  service.setModel('');
  const defaultRuntime = await service.prepareRequest({ model: '', reasoningEffort: '', speed: '' });
  assert.equal(defaultRuntime.model, DEFAULT_OPEN_CODE_MODEL);
  assert.equal(first.text, 'Hello');
  assert.equal(first.threadId, 'chat-1');
  assert.deepEqual(deltas, ['Hel', 'lo']);
  assert.deepEqual(callbackPayloads.map(payload => payload.fullText), ['Hel', 'Hello']);
  assert.deepEqual(textEvents.slice(0, 2).map(payload => payload.text), ['Hel', 'lo']);
  assert.ok(textEvents.slice(0, 2).every(payload => payload.requestId === first.requestId));
  assert.equal(second.text, 'Hello');
  const posts = calls.filter(call => call.url.endsWith('/chat/completions'));
  assert.equal(posts.length, 2);
  assert.equal(posts[0].headers.authorization, 'Bearer go_test_secret');
  assert.equal(posts[0].headers['user-agent'], 'core-temp-helper-opencode-test/1.0');
  assert.equal(posts[0].headers['x-opencode-session'], 'conversation-42');
  assert.equal(posts[1].headers['x-opencode-session'], 'conversation-42');
  assert.equal(calls.find(call => call.url.endsWith('/config')).headers.authorization, 'Bearer go_test_secret');
  assert.equal(posts[0].headers['x-opencode-org-id'], 'fixture workspace');
  assert.equal(posts[0].headers['x-untrusted-header'], undefined);
  assert.ok(calls.every(call => !call.url.includes('/zen/') && !call.url.endsWith('/models') && !call.url.endsWith('/usage')));
});

test('merges current documented Go additions with their labels and protocol families', async t => {
  const fixture = await listen(async (request, response) => {
    assert.equal(request.url, '/console/api/v2/config');
    return sendJson(response, goConfig(request, [
      { id: 'claude-haiku-5-5' },
      { id: 'step-5-preview-free' },
      { id: 'space-bunny' },
    ]));
  });
  t.after(fixture.close);

  const service = createService(fixture.baseUrl);
  const catalog = await service.getModelCatalog({ force: true });
  const models = new Map(catalog.models.map(model => [model.model, model]));
  assert.equal(models.get('claude-haiku-5-5').displayName, 'Claude Haiku 5.5');
  assert.equal(models.get('claude-haiku-5-5').protocol, OPEN_CODE_PROTOCOLS.MESSAGES);
  assert.equal(models.get('step-5-preview-free').displayName, 'Step 5 Preview Free');
  assert.equal(models.get('step-5-preview-free').protocol, OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS);
  assert.equal(models.get('space-bunny').displayName, 'Space Bunny');
  assert.equal(models.get('space-bunny').protocol, OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS);
  assert.equal(models.has('space-bunny-free'), false);
});

test('routes Responses and Claude Messages using their native bodies and authentication', async t => {
  const requests = [];
  const fixture = await listen(async (request, response) => {
    if (request.url === '/console/api/v2/config') {
      return sendJson(response, goConfig(request, [{ id: 'gpt-6-luna' }, { id: 'claude-haiku-5-5' }]));
    }
    const body = await readJson(request);
    requests.push({ url: request.url, headers: request.headers, body });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    if (request.url.endsWith('/responses')) {
      response.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Response text"}\n\n');
      return response.end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp-1"}}\n\n');
    }
    response.write('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Message text"}}\n\n');
    response.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    response.end('event: ping\ndata: {"type":"ping","cost":"0.001"}\n\n');
  });
  t.after(fixture.close);

  const service = createService(fixture.baseUrl, { model: 'gpt-6-luna', reasoningEffort: 'high' });
  const responseResult = await service.requestText({ question: 'Reason', sessionId: 'same-chat' });
  service.setModel('claude-haiku-5-5');
  const messageResult = await service.requestText({ question: 'Explain', sessionId: 'same-chat' });
  assert.equal(responseResult.text, 'Response text');
  assert.equal(responseResult.threadId, 'resp-1');
  assert.equal(messageResult.text, 'Message text');

  const responses = requests.find(item => item.url.endsWith('/responses'));
  assert.equal(responses.url, '/inference/go/openai/v1/responses');
  assert.equal(responses.headers.authorization, 'Bearer go_test_secret');
  assert.equal(responses.headers['x-api-key'], undefined);
  assert.equal(responses.body.input, 'PROMPT:Reason');
  assert.equal(responses.body.max_output_tokens, 4096);
  assert.deepEqual(responses.body.reasoning, { effort: 'high' });

  const messages = requests.find(item => item.url.endsWith('/messages'));
  assert.equal(messages.url, '/inference/go/anthropic/v1/messages');
  assert.equal(messages.headers.authorization, 'Bearer go_test_secret');
  assert.equal(messages.headers['x-api-key'], undefined);
  assert.equal(messages.headers['anthropic-version'], '2023-06-01');
  assert.equal(messages.body.max_tokens, 4096);
  assert.equal(messages.body.messages[0].content, 'PROMPT:Explain');
});

test('encodes screenshots only for a model advertised as vision capable', async t => {
  let postedBody;
  const fixture = await listen(async (request, response) => {
    if (request.url === '/console/api/v2/config') {
      return sendJson(response, goConfig(request, [
        { id: 'deepseek-v4-flash-vision-exp' },
        { id: 'glm-5.3-flash' },
      ]));
    }
    postedBody = await readJson(request);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: {"choices":[{"delta":{"content":"I can see it"}}]}\n\ndata: [DONE]\n\n');
  });
  t.after(fixture.close);

  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencode-service-'));
  const imagePath = path.join(tempDir, 'capture.png');
  await fs.promises.writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  t.after(() => fs.promises.rm(tempDir, { recursive: true, force: true }));

  const service = createService(fixture.baseUrl, { model: 'deepseek-v4-flash-vision-exp' });
  const result = await service.requestScreenshot({ screenshotPath: imagePath, question: 'What is shown?' });
  assert.equal(result.text, 'I can see it');
  const content = postedBody.messages[0].content;
  assert.equal(content[0].type, 'text');
  assert.match(content[1].image_url.url, /^data:image\/png;base64,/);

  service.setModel('glm-5.3-flash');
  await assert.rejects(
    service.requestScreenshot({ screenshotPath: imagePath, question: 'What is shown?' }),
    error => error.code === 'MODEL_NO_IMAGES'
  );
  await assert.rejects(
    service.assertImageSupport('future-unknown-model'),
    error => error.code === 'MODEL_NO_IMAGES' && /future-unknown-model/.test(error.message)
  );
});

test('cancels an in-flight stream and bounds/redacts authentication errors after updateApiKey', async t => {
  let postStartedResolve;
  const postStarted = new Promise(resolve => { postStartedResolve = resolve; });
  const fixture = await listen(async (request, response) => {
    if (request.url === '/console/api/v2/config') {
      if (request.headers.authorization === 'Bearer replacement_secret') {
        return sendJson(response, { error: { message: `bad replacement_secret ${'x'.repeat(7000)}` } }, 401);
      }
      return sendJson(response, goConfig(request, [{ id: 'glm-5.3-flash' }]));
    }
    postStartedResolve();
    request.once('close', () => response.destroy());
  });
  t.after(fixture.close);

  const service = createService(fixture.baseUrl, { model: 'glm-5.3-flash' });
  const pending = service.requestText({ question: 'Wait here' });
  await postStarted;
  assert.equal(service.cancelCurrent('Stopped by test.'), true);
  await assert.rejects(pending, error => error.code === 'OPENCODE_CANCELLED' && error.message === 'Stopped by test.');

  assert.equal(service.updateApiKey('replacement_secret'), true);
  const status = await service.preflight({ force: true });
  assert.equal(status.authenticated, false);
  assert.equal(status.setupMessage.includes('replacement_secret'), false);
  assert.ok(status.setupMessage.length <= 6000);
});

test('credential replacement cannot publish a stale in-flight preflight result', async t => {
  let oldProbeStartedResolve;
  const oldProbeStarted = new Promise(resolve => { oldProbeStartedResolve = resolve; });
  let releaseOldProbe;
  const oldProbeRelease = new Promise(resolve => { releaseOldProbe = resolve; });
  const fixture = await listen(async (request, response) => {
    assert.equal(request.url, '/console/api/v2/config');
    if (request.headers.authorization === 'Bearer old_secret') {
      oldProbeStartedResolve();
      await oldProbeRelease;
      return sendJson(response, { error: { message: 'old key rejected' } }, 401);
    }
    assert.equal(request.headers.authorization, 'Bearer new_secret');
    return sendJson(response, goConfig(request, [{ id: 'glm-5.3-flash' }]));
  });
  t.after(fixture.close);

  const service = createService(fixture.baseUrl, { apiKey: 'old_secret', model: 'glm-5.3-flash' });
  const stale = service.preflight({ force: true });
  await oldProbeStarted;
  service.updateApiKey('new_secret');
  const fresh = service.preflight();
  releaseOldProbe();
  const [staleResult, freshResult] = await Promise.all([stale, fresh]);
  assert.equal(staleResult.ok, true);
  assert.equal(freshResult.ok, true);
  assert.equal((await service.preflight()).ok, true);
});

test('authenticated discovery never substitutes Console/PAYG models for Go access', async t => {
  let posts = 0;
  const fixture = await listen(async (request, response) => {
    if (request.method === 'POST') posts += 1;
    const config = goConfig(request, [{ id: 'glm-5.3-flash' }]);
    delete config.providers['opencode-go'];
    return sendJson(response, config);
  });
  t.after(fixture.close);
  const service = createService(fixture.baseUrl, { model: 'payg-only' });
  const status = await service.preflight();
  assert.equal(status.ok, false);
  assert.equal(status.authenticated, true);
  assert.match(status.setupMessage, /does not advertise an OpenCode Go subscription/);
  const catalog = await service.getModelCatalog({ force: true });
  assert.equal(catalog.available, false);
  await assert.rejects(service.requestText({ question: 'Do not run' }), error => error.code === 'OPENCODE_GO_UNAVAILABLE');
  assert.equal(posts, 0);
});

test('Go config package metadata is authoritative and projects no secrets or arbitrary headers', async t => {
  let posted;
  const fixture = await listen(async (request, response) => {
    if (request.url === '/console/api/v2/config') {
      const config = goConfig(request, [{
        id: 'claude-name-but-chat-package',
        package: 'aisdk:@ai-sdk/openai-compatible',
        settings: { baseURL: `http://${request.headers.host}/inference/go/openai/v1`, apiKey: 'ignored_config_secret' },
        modelID: 'wire-alias',
        name: 'Safe label go_test_secret',
        description: 'ignored_config_secret',
        headers: { 'Authorization': 'Bearer ignored_config_secret', 'x-api-key': 'ignored_config_secret',
          'X-OpenCode-Org-ID': 'model workspace' },
        capabilities: { input: ['text', 'image', 'pdf'] },
      }]);
      return sendJson(response, config);
    }
    posted = { url: request.url, headers: request.headers, body: await readJson(request) };
    return sendJson(response, { choices: [{ message: { content: 'Done' } }] });
  });
  t.after(fixture.close);
  const service = createService(fixture.baseUrl, { model: 'claude-name-but-chat-package' });
  const catalog = await service.getModelCatalog();
  assert.equal(catalog.available, true);
  assert.equal(catalog.models.length, 1);
  assert.deepEqual(catalog.models[0].inputModalities, ['text', 'image']);
  assert.equal(catalog.models[0].protocol, OPEN_CODE_PROTOCOLS.CHAT_COMPLETIONS);
  assert.equal(catalog.models[0].displayName, 'Safe label [redacted]');
  assert.ok(!JSON.stringify(catalog).includes('ignored_config_secret'));
  assert.ok(!JSON.stringify(catalog).includes('go_test_secret'));
  assert.ok(!JSON.stringify(catalog).includes('baseURL'));
  assert.equal((await service.requestText({ question: 'Hi' })).text, 'Done');
  assert.equal(posted.url, '/inference/go/openai/v1/chat/completions');
  assert.equal(posted.body.model, 'wire-alias');
  assert.equal(posted.headers.authorization, 'Bearer go_test_secret');
  assert.equal(posted.headers['x-api-key'], undefined);
  assert.equal(posted.headers['x-untrusted-header'], undefined);
  assert.equal(posted.headers['x-opencode-org-id'], 'model workspace');
});

test('unsafe, PAYG, and mismatched account routes cannot receive credentials', async t => {
  const fixture = await listen(async (request, response) => {
    assert.equal(request.url, '/console/api/v2/config');
    const config = goConfig(request, [
      { id: 'safe' },
      { id: 'external', settings: { baseURL: 'https://other.example/inference/go/openai/v1' } },
      { id: 'userinfo', settings: { baseURL: 'https://key@opencode.ai/inference/go/openai/v1' } },
      { id: 'payg', settings: { baseURL: `http://${request.headers.host}/inference/openai/v1` } },
      { id: 'query', settings: { baseURL: `http://${request.headers.host}/inference/go/openai/v1?token=ignored` } },
      { id: 'wrong-family', package: 'aisdk:@ai-sdk/anthropic', settings: { baseURL: `http://${request.headers.host}/inference/go/openai/v1` } },
      { id: 'unknown-sdk', package: 'some-package' },
    ]);
    return sendJson(response, config);
  });
  t.after(fixture.close);
  const service = createService(fixture.baseUrl);
  const catalog = await service.getModelCatalog();
  assert.deepEqual(catalog.models.map(model => model.model), ['safe']);
  await assert.rejects(service.prepareRequest({ model: 'payg-only' }), error => error.code === 'OPENCODE_MODEL_UNAVAILABLE');
  await assert.rejects(service.requestText({ model: 'external', question: 'No outbound request' }),
    error => error.code === 'OPENCODE_MODEL_UNAVAILABLE');
  assert.throws(() => new OpenCodeService({ apiKey: 'test', baseUrl: 'https://other.example/', promptBuilder }),
    error => error.code === 'INVALID_BASE_URL');
  assert.throws(() => new OpenCodeService({ env: { OPENCODE_GO_BASE_URL: fixture.baseUrl }, promptBuilder }),
    error => error.code === 'INVALID_BASE_URL');
  const migrated = new OpenCodeService({ apiKey: '', baseUrl: 'https://opencode.ai/zen/go/v1', promptBuilder });
  assert.equal(migrated.baseUrl.href, 'https://opencode.ai/inference/go/openai/v1/');
});

test('authoritative text-only capabilities override historical vision fallback', async t => {
  const fixture = await listen(async (request, response) => {
    return sendJson(response, goConfig(request, [{ id: 'deepseek-v4-flash-vision-exp', inputModalities: ['text'] }]));
  });
  t.after(fixture.close);
  const service = createService(fixture.baseUrl);
  await service.getModelCatalog();
  await assert.rejects(service.assertImageSupport('deepseek-v4-flash-vision-exp'), error => error.code === 'MODEL_NO_IMAGES');
});

test('empty or unsupported authoritative media capabilities do not enable historical vision', async t => {
  for (const inputModalities of [[], ['pdf']]) {
    await t.test(JSON.stringify(inputModalities), async child => {
      const fixture = await listen(async (request, response) => {
        return sendJson(response, goConfig(request, [{ id: 'deepseek-v4-flash-vision-exp', inputModalities }]));
      });
      child.after(fixture.close);
      const service = createService(fixture.baseUrl);
      const catalog = await service.getModelCatalog();
      assert.deepEqual(catalog.models[0].inputModalities, ['text']);
      await assert.rejects(service.assertImageSupport('deepseek-v4-flash-vision-exp'), error => error.code === 'MODEL_NO_IMAGES');
    });
  }
});

test('credential replacement cannot publish a stale in-flight catalog or expose an old key echo', async t => {
  let startedResolve;
  const started = new Promise(resolve => { startedResolve = resolve; });
  let releaseResolve;
  const release = new Promise(resolve => { releaseResolve = resolve; });
  const fixture = await listen(async (request, response) => {
    if (request.headers.authorization === 'Bearer old_catalog_secret') {
      startedResolve();
      await release;
      return sendJson(response, { error: { message: 'old_catalog_secret rejected' } }, 401);
    }
    assert.equal(request.headers.authorization, 'Bearer new_catalog_secret');
    return sendJson(response, goConfig(request, [{ id: 'new-model' }]));
  });
  t.after(fixture.close);
  const service = createService(fixture.baseUrl, { apiKey: 'old_catalog_secret' });
  const oldCatalog = service.getModelCatalog({ force: true });
  await started;
  service.updateApiKey('new_catalog_secret');
  const newCatalog = service.getModelCatalog({ force: true });
  releaseResolve();
  const results = await Promise.all([oldCatalog, newCatalog]);
  for (const catalog of results) {
    assert.equal(catalog.available, true);
    assert.deepEqual(catalog.models.map(model => model.model), ['new-model']);
    assert.ok(!JSON.stringify(catalog).includes('old_catalog_secret'));
  }
  assert.deepEqual((await service.getModelCatalog()).models.map(model => model.model), ['new-model']);
});

test('discovery failures are not converted into authenticated ready status by a public catalog', async t => {
  for (const statusCode of [401, 403, 404, 429, 500]) {
    await t.test(`HTTP ${statusCode}`, async child => {
      const fixture = await listen(async (request, response) => {
        assert.equal(request.url, '/console/api/v2/config');
        return sendJson(response, { error: { message: 'Denied go_test_secret' } }, statusCode);
      });
      child.after(fixture.close);
      const service = createService(fixture.baseUrl);
      const status = await service.preflight();
      assert.equal(status.ok, false);
      assert.equal(status.authenticated, false);
      assert.equal(status.authenticationChecked, false);
      assert.equal(status.errorCode, ({ 401: 'OPENCODE_NOT_AUTHENTICATED', 403: 'OPENCODE_FORBIDDEN',
        404: 'OPENCODE_REQUEST_FAILED', 429: 'OPENCODE_RATE_LIMITED', 500: 'OPENCODE_UNAVAILABLE' })[statusCode]);
      assert.ok(!status.setupMessage.includes('go_test_secret'));
      assert.equal((await service.getModelCatalog({ force: true })).available, false);
      await assert.rejects(service.ensureReady(), error => error.code === status.errorCode);
    });
  }
});

test('discovery timeout and malformed JSON retain their errors without claiming authentication', async t => {
  await t.test('timeout', async child => {
    const fixture = await listen(async (request, response) => {
      request.once('close', () => response.destroy());
    });
    child.after(fixture.close);
    const service = createService(fixture.baseUrl, { probeTimeoutMs: 30 });
    const status = await service.preflight();
    assert.equal(status.ok, false);
    assert.equal(status.authenticated, false);
    assert.equal(status.authenticationChecked, false);
    assert.equal(status.errorCode, 'OPENCODE_TIMEOUT');
    await assert.rejects(service.ensureReady(), error => error.code === 'OPENCODE_TIMEOUT' && error.retryable);
  });
  await t.test('malformed JSON', async child => {
    const fixture = await listen(async (request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{bad json');
    });
    child.after(fixture.close);
    const service = createService(fixture.baseUrl);
    const status = await service.preflight();
    assert.equal(status.ok, false);
    assert.equal(status.authenticated, false);
    assert.equal(status.authenticationChecked, false);
    assert.equal(status.errorCode, 'OPENCODE_INVALID_RESPONSE');
    await assert.rejects(service.ensureReady(), error => error.code === 'OPENCODE_INVALID_RESPONSE');
  });
});

test('SSE parser accepts BOM, CRLF split across chunks, and bare CR framing', () => {
  const events = [];
  const parser = new SseParser(event => events.push(event));
  parser.push('\ufeffevent: first\r');
  parser.push('\ndata: one\r\rdata: two\r');
  parser.push('\r');
  parser.end();
  assert.deepEqual(events, [
    { event: 'first', data: 'one' },
    { event: 'message', data: 'two' },
  ]);
});
