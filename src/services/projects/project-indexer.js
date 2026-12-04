'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const P = require('./project-policy');
const { extractResume } = require('../resume-extractor');

async function extractLocalDocument(buffer, extension) {
  const result = await extractResume(buffer, extension);
  if (!result || typeof result.text !== 'string') throw new Error('Document text is unavailable.');
  return result.text;
}

function makeCollector(config, progress) {
  const files = [], omitted = [], counts = {};
  let bytes = 0, visited = 0, partial = false;
  const omit = (file, reason) => { counts[reason] = (counts[reason] || 0) + 1; if (omitted.length < 2000) omitted.push({ path: file, reason }); };
  const excluded = file => config.excludePaths.some(exclude => file === exclude || file.startsWith(exclude + '/'));
  const acceptText = (file, value) => {
    if (typeof value !== 'string' || value.includes('\0')) return omit(file, 'Unreadable document text');
    const text = value.replace(/\r\n?/g, '\n');
    const buffer = Buffer.from(text, 'utf8');
    if (buffer.length > config.limits.fileBytes) return omit(file, 'Extracted text file size limit');
    if (P.containsSecret(text)) return omit(file, 'Possible credential in file content');
    if (/auto[- ]generated|generated file.{0,40}do not edit/i.test(text.slice(0, 500))) return omit(file, 'Generated file');
    if (bytes + buffer.length > config.limits.totalBytes || files.length >= config.limits.files) return omit(file, 'Index size limit');
    bytes += buffer.length;
    files.push({ path: file, bytes: buffer.length, hash: P.hash(buffer), text, sections: P.sections(text) });
  };
  const accept = (file, buffer) => {
    const text = P.decodeText(buffer);
    if (text === null) return omit(file, 'Binary or non-UTF-8 text');
    acceptText(file, text);
  };
  const eligible = (file, size, rules) => {
    const reason = P.hardReason(file, false, config.kind === 'local');
    if (reason) { omit(file, reason); return false; }
    if (excluded(file)) { omit(file, 'Excluded by you'); return false; }
    if (!config.includePaths.includes(file) && P.ignored(file, rules)) { omit(file, 'Ignore rule'); return false; }
    const richDocument = Boolean(P.richDocumentExtension(file));
    const rawLimit = richDocument && config.scope === 'memory' ? config.limits.documentBytes : config.limits.fileBytes;
    if (size > rawLimit) { omit(file, richDocument ? 'Document file size limit' : 'File size limit'); return false; }
    if (files.length >= config.limits.files || bytes >= config.limits.totalBytes) { omit(file, 'Index size limit'); return false; }
    return true;
  };
  return { files, omit, eligible, accept, acceptText, excluded,
    tick() { visited++; if (visited % 25 === 0) progress({ visited, included: files.length }); if (visited > 50000) { partial = true; return false; } return true; },
    finish(revision) {
      files.sort((a, b) => a.path.localeCompare(b.path));
      return { version: 1, scope: config.scope || 'project', indexedAt: new Date().toISOString(), revision: { ...revision, contentHash: P.hash(files.map(file => file.path + ':' + file.hash).join('\n')) },
        files, omitted, stats: { files: files.length, bytes, omitted: Object.values(counts).reduce((sum, count) => sum + count, 0), reasons: counts, listingIncomplete: partial } };
    },
    setPartial() { partial = true; },
  };
}

async function localIndex(config, { progress = () => {}, cacheRoot = '', extractDocument = extractLocalDocument } = {}) {
  const root = await fs.realpath(config.location).catch(() => { throw new Error('The local project folder is unavailable.'); });
  if (!(await fs.stat(root)).isDirectory()) throw new Error('Choose a project folder.');
  const withSeparator = value => value.endsWith(path.sep) ? value : value + path.sep;
  const rootPrefix = withSeparator(root).toLowerCase();
  const storePrefix = cacheRoot ? withSeparator(path.resolve(cacheRoot)).toLowerCase() : '';
  const collector = makeCollector(config, progress);
  const inside = value => value.toLowerCase().startsWith(rootPrefix);
  async function readIgnore(directory, name, base) {
    const file = path.join(directory, name);
    try {
      const stat = await fs.lstat(file);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 128 * 1024 || !inside(await fs.realpath(file))) return null;
      return P.ignoreRule(base, await fs.readFile(file, 'utf8'));
    } catch (_) { return null; }
  }
  const rootRules = [];
  const gitInfo = await readIgnore(path.join(root, '.git', 'info'), 'exclude', '');
  if (gitInfo) rootRules.push(gitInfo);
  async function walk(directory, base, parents) {
    const rules = [...parents];
    const own = await readIgnore(directory, '.gitignore', base); if (own) rules.push(own);
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); }
    catch (_) { collector.omit(base || '.', 'Folder unavailable'); return; }
    // A nested repository is a separate source, not an implicit submodule import.
    if (base && entries.some(entry => entry.name === '.git')) { collector.omit(base, 'Nested repository'); return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!collector.tick()) return;
      const relative = base ? `${base}/${entry.name}` : entry.name;
      let safe;
      try { safe = P.relativePath(relative); } catch (_) { collector.omit(relative, 'Invalid file path'); continue; }
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) { collector.omit(safe, 'Symlink or junction'); continue; }
      const reason = P.hardReason(safe, entry.isDirectory(), config.kind === 'local');
      if (reason) { collector.omit(safe, reason); continue; }
      const resolved = await fs.realpath(full).catch(() => '');
      if (!resolved || !inside(resolved) || (storePrefix && (resolved.toLowerCase() + path.sep).startsWith(storePrefix))) { collector.omit(safe, 'Outside selected folder or app cache'); continue; }
      if (entry.isDirectory()) {
        if (collector.excluded(safe)) { collector.omit(safe, 'Excluded by you'); continue; }
        if (P.ignored(safe + '/', rules) && !config.includePaths.some(file => file.startsWith(safe + '/'))) { collector.omit(safe, 'Ignored folder'); continue; }
        await walk(full, safe, rules);
      } else if (entry.isFile()) {
        try {
          const handle = await fs.open(full, 'r');
          try {
            const stat = await handle.stat();
            if ((await fs.lstat(full)).isSymbolicLink() || !inside(await fs.realpath(full))) { collector.omit(safe, 'Symlink or outside selected folder'); continue; }
            if (!stat.isFile() || !collector.eligible(safe, stat.size, rules)) continue;
            const extension = P.richDocumentExtension(safe);
            const rawLimit = extension && config.scope === 'memory' ? config.limits.documentBytes : config.limits.fileBytes;
            const buffer = Buffer.alloc(Math.min(rawLimit + 1, stat.size + 1));
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            if (bytesRead > rawLimit) collector.omit(safe, extension ? 'Document file size limit' : 'File size limit');
            else {
              const content = buffer.subarray(0, bytesRead);
              if (!extension) collector.accept(safe, content);
              else {
                try { collector.acceptText(safe, await extractDocument(content, extension, safe)); }
                catch (_) { collector.omit(safe, 'Unreadable PDF or DOCX document'); }
              }
            }
          } finally { await handle.close(); }
        } catch (_) { collector.omit(safe, 'File unavailable'); }
      }
    }
  }
  await walk(root, '', rootRules);
  let commit = null;
  try {
    const gitDir = path.join(root, '.git');
    if (!(await fs.lstat(gitDir)).isSymbolicLink() && (await fs.stat(gitDir)).isDirectory()) {
      const head = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
      if (/^[0-9a-f]{40,64}$/i.test(head)) commit = head;
      else if (/^ref: refs\/[a-z0-9_./-]+$/i.test(head) && !head.includes('..')) {
        const refPath = path.join(gitDir, head.slice(5));
        if (inside(await fs.realpath(refPath))) {
          const ref = (await fs.readFile(refPath, 'utf8')).trim(); if (/^[0-9a-f]{40,64}$/i.test(ref)) commit = ref;
        }
      }
    }
  } catch (_) { /* A plain folder or worktree still gets a content revision. */ }
  return collector.finish({ kind: 'working-files', commit });
}

function githubClient(config, { fetchImpl = fetch } = {}) {
  const base = `https://api.github.com/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;
  return async function get(route, limit = 16 * 1024 * 1024) {
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'Core-Temp-Helper' };
    let response;
    try { response = await fetchImpl(base + route, { method: 'GET', headers, signal: AbortSignal.timeout(15000), redirect: 'error' }); }
    catch (_) { throw new Error('GitHub is unavailable or the request timed out.'); }
    if (!response.ok) {
      if (response.status === 401 || response.status === 404) throw Object.assign(new Error('GitHub could not find a public repository or branch at this address. Only public GitHub repositories are supported.'), { code: route === '' ? 'GITHUB_NOT_PUBLIC' : 'GITHUB_BRANCH_UNAVAILABLE' });
      if (response.status === 403 || response.status === 429) throw new Error('GitHub public access is unavailable or its rate limit was reached. Please retry later.');
      throw new Error(`GitHub could not read this repository (${response.status}).`);
    }
    let size = 0; const chunks = [];
    for await (const chunk of response.body) { size += chunk.length; if (size > limit) { await response.body.cancel?.().catch(() => {}); throw new Error('GitHub returned more data than the index limit allows.'); } chunks.push(chunk); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { throw new Error('GitHub returned an unreadable response.'); }
  };
}
async function githubIndex(config, options = {}) {
  const get = githubClient(config, options);
  const collector = makeCollector(config, options.progress || (() => {}));
  const repository = await get('');
  if (repository.private !== false || (repository.visibility && repository.visibility !== 'public')) {
    throw Object.assign(new Error('Only public GitHub repositories are supported.'), { code: 'GITHUB_NOT_PUBLIC' });
  }
  const branch = config.branch || repository.default_branch;
  if (!branch) throw new Error('This repository has no branch to index.');
  const revision = await get(`/commits/${encodeURIComponent(branch)}`);
  const commit = revision.sha, treeSha = revision.commit?.tree?.sha;
  const validSha = value => /^[a-f0-9]{40,64}$/i.test(value || '');
  if (!validSha(commit) || !validSha(treeSha)) throw new Error('GitHub did not return a valid repository revision.');
  let entries = [];
  const tree = await get(`/git/trees/${treeSha}?recursive=1`);
  if (!tree.truncated) entries = tree.tree || [];
  else {
    const queue = [{ sha: treeSha, prefix: '' }];
    let treeEntries = 0;
    while (queue.length && treeEntries < 50000) {
      const next = queue.shift();
      const subtree = await get(`/git/trees/${next.sha}`);
      if (subtree.truncated) collector.setPartial();
      for (const entry of subtree.tree || []) {
        treeEntries++;
        if (treeEntries > 50000) { collector.setPartial(); break; }
        let name;
        try { name = P.relativePath(next.prefix + entry.path); } catch (_) { collector.omit(String(entry.path), 'Invalid file path'); continue; }
        if (entry.type === 'tree') {
          const reason = P.hardReason(name, true);
          if (reason) collector.omit(name, reason);
          else if (validSha(entry.sha)) queue.push({ sha: entry.sha, prefix: name + '/' });
        } else entries.push({ ...entry, path: name });
      }
      options.progress?.({ visited: treeEntries, included: 0 });
    }
    if (queue.length) collector.setPartial();
  }
  entries.sort((a, b) => String(a.path).localeCompare(String(b.path)));
  const blobs = new Map();
  const readBlob = async entry => {
    if (!validSha(entry.sha)) throw new Error('GitHub returned an invalid file revision.');
    const data = await get(`/git/blobs/${entry.sha}`, Math.max(1024 * 1024, config.limits.fileBytes * 2));
    if (data.encoding !== 'base64' || typeof data.content !== 'string') throw new Error('GitHub returned unreadable file content.');
    return Buffer.from(data.content, 'base64');
  };
  const rules = [];
  for (const entry of entries.filter(item => /(?:^|\/)\.gitignore$/.test(item.path))) {
    if (entry.type !== 'blob' || entry.mode === '120000' || entry.size > 128 * 1024 || rules.length >= 100 || P.hardReason(entry.path)) continue;
    const buffer = await readBlob(entry); blobs.set(entry.path, buffer);
    const text = P.decodeText(buffer); if (text !== null) rules.push(P.ignoreRule(entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '', text));
  }
  rules.sort((a, b) => a.base.split('/').length - b.base.split('/').length);
  let batch = [];
  const flush = async () => {
    await Promise.all(batch.map(async entry => {
      const buffer = blobs.get(entry.path) || await readBlob(entry);
      if (buffer.length > config.limits.fileBytes) collector.omit(entry.path, 'File size limit'); else collector.accept(entry.path, buffer);
    })); batch = [];
  };
  for (const entry of entries) {
    if (!collector.tick()) break;
    let file;
    try { file = P.relativePath(entry.path); } catch (_) { collector.omit(String(entry.path), 'Invalid file path'); continue; }
    if (entry.type === 'tree') continue;
    if (entry.type !== 'blob' || entry.mode === '120000') { collector.omit(file, 'Submodule or symlink'); continue; }
    if (!collector.eligible(file, Number(entry.size) || 0, rules)) continue;
    batch.push({ ...entry, path: file });
    if (batch.length >= Math.min(6, config.limits.files - collector.files.length)) await flush();
  }
  if (batch.length) await flush();
  return collector.finish({ kind: 'github', commit, branch, visibility: 'public' });
}
module.exports = { localIndex, githubIndex, githubClient, extractLocalDocument };
