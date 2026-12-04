# Core Temp Helper custom fork

This is the custom Windows portable application source derived from [OpenCluely](https://github.com/TechyCSR/OpenCluely). It includes Codex and OpenCode Go answer adapters, folder-backed context, clipboard handling, answer-copy controls, and application-specific window-safety logic. Use it only where assistance is explicitly permitted. No application can guarantee that its presence is undetectable.

## Runtime and configuration

This is a source snapshot, not a standalone installer. The preserved package metadata does not define a build or start command. Running the full application requires its matching Windows x64 portable Electron runtime, unpacked resources, sidecar components, and optional provider tools. The included `native/core-temp-helper-focus.node` is a runtime-required prebuilt addon; its build sources are not part of this snapshot, and it must match the runtime's architecture and Electron ABI. Do not replace the portable runtime with an arbitrary Electron version.

Copy `env.example` to an appropriate local configuration file and supply credentials privately. Never commit the resulting file. OpenCode Go requires a valid account key; Codex requires its separately installed/configured CLI. The legacy Whisper microphone-answer path still uses the Gemini service and is not automatically routed through the custom OpenCode adapter. Local Whisper additionally requires Python, its packages and model weights; none are included.

## Tests

The 101 included fixture/mocked tests run on Node.js 24 without installing application dependencies. From this directory:

```powershell
npm test -- --test-isolation=none "test/*.test.js"
```

The direct equivalent is:

```powershell
node --test --test-isolation=none "test/*.test.js"
```

Tests use synthetic credentials and temporary local fixtures, including loopback HTTP servers; a sandbox that blocks loopback requires an appropriate test permission. They are not proof of live provider access or full portable-app readiness. For application dependency preparation, `npm install --ignore-scripts` resolves the preserved manifest, but does not supply the portable runtime. No package lockfile was present, so dependency resolution is not a reproducible locked build.

## Packaging tools

`tools/repack-asar.mjs` can overlay source files onto an existing compatible archive and verify the result. Keep the original archive and its unpacked directory together. Use an explicit overlay directory and a new output path; review the exact changed-file inventory before any deployment. This repository does not include a portable runtime archive or machine-specific deployment/restart scripts.

## Included and excluded material

The snapshot includes app code, tests, prompts, static assets, general archive utilities, the native addon, and third-party notices. It excludes credentials, runtime profiles, resumes, folder-memory contents, transcripts, screenshots, logs, sessions, model weights, virtual environments, caches, installed dependencies, packaged applications, previous handoffs, and machine-bound maintenance scripts/documentation. The configuration example is newly generated with empty credentials, not copied from a personal configuration.

## License and attribution

The existing root `LICENSE` (Apache-2.0 text) and `package.json` metadata (`ISC`) are preserved unchanged. These declarations are inconsistent and require clarification before choosing a definitive project license; this snapshot does not silently resolve that discrepancy. Preserve upstream attribution and applicable notices. Additional notices are in `third_party/`, and existing vendor headers remain intact. Font Awesome's fonts and code retain their separate license terms.
