# Codex interview service

CommonJS entry point:

```js
const { createCodexService } = require('./src/services/codex');

const codex = createCodexService({
  profileDir: 'C:\\path\\to\\profile'
});

const status = await codex.preflight();
if (!status.ok) {
  showProtectedError(status.setupMessage);
  return;
}

const result = await codex.requestAnswer({
  question: 'Tell me about a time you resolved a difficult production issue.',
  transcript: recentTranscript,
  screenshotPath: optionalPngPath,
  onText: chunk => appendToProtectedOverlay(chunk)
});
```

## API

- `preflight({ force? })` checks CLI availability/version, command help, `exec --json`, image attachment support, and `codex login status`. It never opens or copies an auth file.
- `checkAvailability()`, `getVersion()`, `getHelp()`, `checkImageCapability()`, and `checkLogin()` expose the individual non-destructive checks when the host needs them separately.
- `requestText(options)` sends a text-only request.
- `requestScreenshot(options)` requires `screenshotPath` and attaches it with the discovered `-i`/`--image` flag.
- `requestAnswer(options)` accepts `question`, recent `transcript`, optional `screenshotPath`, optional `programmingLanguage`, `AbortSignal`, `timeoutMs`, and `onText`/`onComplete`/`onError` callbacks.
- `cancelCurrent(reason?)` cancels the active child process. A concurrent request rejects with `CODEX_BUSY`.
- `getModelCatalog({ force? })` discovers picker-visible models through a short-lived, hidden stdio `codex app-server` using `model/list` and `config/read`. It returns model metadata and the configured default only; no full configuration, credentials, or native UI are exposed.
- `setModel(id)` chooses the model for subsequent requests. The empty string inherits the Codex default. `CODEX_MODEL` initializes this choice; the settings controller saves it separately from the user's Codex configuration. Explicit catalog models use their suggested reasoning level, avoiding an incompatible inherited effort. Known text-only models reject screenshots with `MODEL_NO_IMAGES`.
- Events are `text`, `complete`, and `request-error`. Raw CLI events, reasoning, command output, and auth material are never emitted.

Rejected errors are `CodexServiceError` objects with `code`, `message`, `retryable`, `setupAction`, `details`, and `toJSON()`.

The service invokes `codex exec --json` in a read-only, no-approval, ephemeral session and sends the constructed prompt over stdin. It intentionally resends bounded transcript/profile context instead of relying on session resumption.

## Diagnostics and tests

The default diagnostic is local-only and does not send a model request:

```powershell
node app\src\services\codex\diagnostic.js
```

Authenticated text and image requests are opt-in via `--text` and `--image`; supplying both performs the two-request smoke check. Run `--help` for examples.

Tests use a fake executable:

```powershell
node --test app\src\services\codex\test\*.test.js
```
