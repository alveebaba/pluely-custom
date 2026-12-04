'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { parentPort, workerData: task } = require('node:worker_threads');
const { localIndex, githubIndex } = require('./project-indexer');
const { retrieveProjects } = require('./project-retrieval');
const { hash, pathList } = require('./project-policy');
const report = snapshot => ({ scope: snapshot.scope || 'project', indexedAt: snapshot.indexedAt, revision: snapshot.revision, stats: snapshot.stats,
  files: snapshot.files.map(file => ({ path: file.path, bytes: file.bytes })), omitted: snapshot.omitted });
async function run() {
  if (task.action === 'index') {
    const options = { cacheRoot: task.cacheRoot, progress: value => parentPort.postMessage({ progress: value }) };
    const snapshot = await (task.config.kind === 'local' ? localIndex(task.config, options) : githubIndex(task.config, options));
    await fs.mkdir(path.dirname(task.output), { recursive: true });
    await fs.writeFile(task.output, JSON.stringify(snapshot), { mode: 0o600 });
    return report(snapshot);
  }
  if (task.action === 'retrieve') return retrieveProjects(task.projects, task.question, task.recent, task.budget, { mode: task.mode });
  const snapshot = JSON.parse(await fs.readFile(task.snapshotPath, 'utf8'));
  if (task.action === 'review') return report(snapshot);
  if (task.action === 'excerpt') {
    const file = snapshot.files.find(file => file.path === task.file);
    if (!file) throw new Error('This file is not included in the saved project context.');
    return { text: file.text.slice(0, 16000), truncated: file.text.length > 16000 };
  }
  if (task.action === 'filter') {
    const excluded = new Set(pathList(task.excluded));
    const removed = snapshot.files.filter(file => excluded.has(file.path));
    snapshot.files = snapshot.files.filter(file => !excluded.has(file.path));
    if (!snapshot.files.length) throw new Error('Select at least one file to use this project.');
    snapshot.omitted.push(...removed.slice(0, 2000).map(file => ({ path: file.path, reason: 'Excluded by you' })));
    snapshot.stats.files = snapshot.files.length;
    snapshot.stats.bytes = snapshot.files.reduce((sum, file) => sum + file.bytes, 0);
    snapshot.stats.omitted += removed.length;
    snapshot.stats.reasons['Excluded by you'] = (snapshot.stats.reasons['Excluded by you'] || 0) + removed.length;
    snapshot.revision.contentHash = hash(snapshot.files.map(file => file.path + ':' + file.hash).join('\n'));
    await fs.writeFile(task.output, JSON.stringify(snapshot), { mode: 0o600 });
    return report(snapshot);
  }
  throw new Error('Unknown project operation.');
}
run().then(result => parentPort.postMessage({ success: true, result })).catch(error => {
  // Only our concise operation messages reach the UI; never print source text or credentials.
  parentPort.postMessage({ success: false, code: error.code, error: error.message?.startsWith('ENOENT') ? 'Saved project context is unavailable.' : error.message });
}).finally(() => parentPort.close());
