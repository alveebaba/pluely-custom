'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const ignore = require('ignore');
const DEFAULT_LIMITS = Object.freeze({ files: 5000, fileBytes: 256 * 1024, totalBytes: 20 * 1024 * 1024 });
const DEFAULT_MEMORY_DOCUMENT_BYTES = 10 * 1024 * 1024;
const HARD_DIRS = new Set('.git node_modules vendor .venv venv dist build target out coverage .cache cache .next .nuxt bin obj .idea .vscode .ssh .aws .azure .codex .terraform __pycache__'.split(' '));
const EXTENSIONS = new Set('js jsx ts tsx mjs cjs py pyi c cc cpp h hpp cs java kt go rs rb php swift scala sh bash ps1 sql graphql gql html htm css scss less vue svelte md mdx rst txt json yaml yml toml xml ini cfg proto tf dockerfile cmake r ex exs erl hs clj dart'.split(' '));
const RICH_DOCUMENT_EXTENSIONS = new Set(['pdf', 'docx']);
const SCOPES = new Set(['project', 'memory']);
function relativePath(value) {
  if (typeof value !== 'string' || value.length > 1000 || /[\x00-\x1f]/.test(value) || /^[\/]|^[a-z]:/i.test(value)) throw new Error('Use a relative file path inside the project.');
  const clean = value.replace(/\\/g, '/').replace(/\/$/, '');
  if (!clean || clean.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid project file path.');
  return clean;
}
function pathList(value) { return [...new Set((Array.isArray(value) ? value : []).slice(0, 10000).map(relativePath))]; }
function limits(value = {}, scope = 'project') {
  const bounded = (key, fallback, min, max) => Math.max(min, Math.min(max, Math.floor(Number(value[key]) || fallback)));
  const normalized = { files: bounded('files', DEFAULT_LIMITS.files, 1, 10000),
    fileBytes: bounded('fileBytes', DEFAULT_LIMITS.fileBytes, 1024, 1024 * 1024),
    totalBytes: bounded('totalBytes', DEFAULT_LIMITS.totalBytes, 1024, 100 * 1024 * 1024) };
  if (scope === 'memory') normalized.documentBytes = bounded('documentBytes', DEFAULT_MEMORY_DOCUMENT_BYTES, 1024 * 1024, 25 * 1024 * 1024);
  return normalized;
}
function githubSource(value, branch = '') {
  const match = String(value || '').trim().match(/^(?:https:\/\/github\.com\/)?([a-z0-9_.-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (!match || ['.', '..'].includes(match[1]) || ['.', '..'].includes(match[2])) throw new Error('Use a GitHub repository URL, such as https://github.com/owner/repo. Enter the branch separately.');
  branch = String(branch || '').trim();
  if (branch.length > 200 || /[\x00-\x1f]/.test(branch)) throw new Error('Invalid branch or revision.');
  return { kind: 'github', owner: match[1], repo: match[2], branch, location: `https://github.com/${match[1]}/${match[2]}` };
}
function projectScope(value) {
  const scope = value == null || value === '' ? 'project' : String(value).trim().toLowerCase();
  if (!SCOPES.has(scope)) throw new Error('Choose project context or local memory.');
  return scope;
}
function normalizeProject(input = {}) {
  if (input.token) throw new Error('GitHub credentials are no longer supported. Link a public repository without a token.');
  const source = input.kind === 'github' ? githubSource(input.location, input.branch) : (() => {
    const location = String(input.location || '').trim().replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(location)) throw new Error('Paste the full path to a local project folder.');
    return { kind: 'local', location: path.resolve(location) };
  })();
  const scope = projectScope(input.scope);
  if (scope === 'memory' && source.kind !== 'local') throw new Error('Memory sources must use a local folder.');
  const name = String(input.name || (source.kind === 'local' ? path.basename(source.location) : source.repo)).trim().slice(0, 100);
  if (!name) throw new Error('Give this project a name.');
  const normalized = { ...source, scope, name, alias: String(input.alias || '').trim().slice(0, 200), contribution: String(input.contribution || '').trim().slice(0, 2000),
    enabled: input.enabled !== false, limits: limits(input.limits, scope), includePaths: pathList(input.includePaths), excludePaths: pathList(input.excludePaths) };
  if (containsSecret([normalized.name, normalized.alias, normalized.contribution, ...normalized.includePaths, ...normalized.excludePaths].join('\n'))) throw new Error('Project descriptions and file rules must not contain credentials.');
  return normalized;
}
function richDocumentExtension(file) {
  const base = String(file || '').replace(/\\/g, '/').split('/').at(-1).toLowerCase();
  const extension = base.includes('.') ? base.split('.').at(-1) : '';
  return RICH_DOCUMENT_EXTENSIONS.has(extension) ? `.${extension}` : '';
}
function hardReason(file, directory = false, allowRichDocuments = false) {
  const parts = file.toLowerCase().split('/');
  if (parts.some((part, index) => HARD_DIRS.has(part) && !(part === 'bin' && parts[index - 1] === 'src'))) return 'Dependencies, generated output, or private configuration';
  const base = parts.at(-1);
  const sourceCode = /\.(?:[cm]?js|jsx|ts|tsx|py|go|rs|java|cs|c|cpp|h|hpp|rb|php|swift|kt)$/.test(base);
  if (/^\.env(?:\.|$)|^(?:auth|config)\.json$/.test(base) || (!sourceCode && /(?:^|[._-])(?:credentials?|secrets?|private[-_]?key|id_rsa|id_ed25519|tokens?)(?:[._-]|$)/.test(base)) || /\.(?:pem|key|p12|pfx|keystore)$/.test(base)) return 'Credential or environment file';
  if (directory) return null;
  if (/\.(?:min\.[jt]s|map|lock)$|^(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock)$/.test(base)) return 'Generated file';
  const ext = base.includes('.') ? base.split('.').at(-1) : '';
  if (!EXTENSIONS.has(ext) && !(allowRichDocuments && RICH_DOCUMENT_EXTENSIONS.has(ext)) &&
      !/^(?:readme|license|dockerfile|makefile|cmakelists\.txt|requirements[^/]*\.txt|\.gitignore)$/i.test(base)) return 'Binary or unsupported file type';
  return null;
}
function containsSecret(text) {
  return /-----BEGIN (?:[A-Z ]+)?PRIVATE KEY-----|\b(?:gh[pousr]_[a-zA-Z0-9_]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AKIA[0-9A-Z]{16}|sk-(?:proj-|svcacct-)?[a-zA-Z0-9_-]{20,})\b|(?:api[_-]?key|client[_-]?secret|password|access[_-]?token)["']?\s*[:=]\s*["'][^"'\r\n]{8,}["']|(?:api[_-]?key|client[_-]?secret|password|access[_-]?token)\s*:\s*(?!process\.|os\.|env\.|null\b)[a-zA-Z0-9_+\/-]{12,}/i.test(text);
}
function decodeText(buffer) {
  if (buffer.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/\r\n?/g, '\n'); } catch (_) { return null; }
}
function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function ignored(file, rules) {
  let excluded = false;
  for (const rule of rules) {
    if (rule.base && !file.startsWith(`${rule.base}/`)) continue;
    const scoped = rule.base ? file.slice(rule.base.length + 1) : file;
    if (!scoped) continue;
    const result = rule.matcher.test(scoped);
    if (result.ignored) excluded = true;
    if (result.unignored) excluded = false;
  }
  return excluded;
}
function ignoreRule(base, text) { return { base, matcher: ignore().add(text) }; }
const STOP = new Set('the and for this that with from how what does did you your our are was were have has can code project projects function return const let var def class public private void string int true false null none implement implementation explain tell about please me my use using when which why work works would should'.split(' '));
function tokens(text) {
  return [...new Set(String(text || '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z][a-z0-9]{1,}/g) || [])].filter(word => !STOP.has(word));
}
function sections(text) {
  const lines = text.split('\n');
  const result = [];
  for (let start = 0; start < lines.length;) {
    let end = Math.min(lines.length, start + 60);
    for (let index = start + 12; index < end; index++) {
      if (/^\s*(?:export\s+)?(?:async\s+)?(?:def |class |function |func |fn |(?:public|private|protected)\s+\w+\s+\w+\s*\()/.test(lines[index])) { end = index; break; }
    }
    let excerpt = lines.slice(start, end).join('\n');
    while (excerpt.length > 3500 && end > start + 1) { end--; excerpt = lines.slice(start, end).join('\n'); }
    result.push({ start: start + 1, end, terms: tokens(excerpt.slice(0, 5000)).slice(0, 250) });
    start = end;
  }
  return result;
}
module.exports = { DEFAULT_LIMITS, DEFAULT_MEMORY_DOCUMENT_BYTES, relativePath, pathList, limits, githubSource, projectScope, normalizeProject,
  richDocumentExtension, hardReason, containsSecret, decodeText, hash, ignored, ignoreRule, tokens, sections };
