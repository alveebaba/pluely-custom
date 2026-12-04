'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// The source-only workspace intentionally has no installed packages. Unit tests
// stub only gitignore matching; packaged-runtime QA exercises the real dependency.
try { require.resolve('ignore'); }
catch (_) {
  const Module = require('node:module');
  const load = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'ignore') return () => ({ add() { return this; }, test() { return { ignored: false, unignored: false }; } });
    return load.call(this, request, parent, isMain);
  };
}

const P = require('../src/services/projects/project-policy');
const { localIndex } = require('../src/services/projects/project-indexer');
const { retrieveProjects } = require('../src/services/projects/project-retrieval');
const { listMemoryFolders } = require('../src/services/projects/local-folder-browser');
const { ProjectContextService } = require('../src/services/projects/project-context.service');

async function temporary(name) {
  return fs.mkdtemp(path.join(os.tmpdir(), `core-temp-helper-${name}-`));
}

test('memory source policy is local-only and legacy records remain project-scoped', () => {
  const location = path.join(os.tmpdir(), 'memory-policy');
  const memory = P.normalizeProject({ kind: 'local', scope: 'memory', location, name: 'Reference notes' });
  const legacy = P.normalizeProject({ kind: 'local', location, name: 'Legacy project' });
  assert.equal(memory.scope, 'memory');
  assert.equal(legacy.scope, 'project');
  assert.equal(memory.limits.documentBytes, 10 * 1024 * 1024);
  assert.equal(Object.hasOwn(legacy.limits, 'documentBytes'), false);
  assert.equal(P.limits({ documentBytes: 1 }, 'memory').documentBytes, 1024 * 1024);
  assert.equal(P.limits({ documentBytes: 100 * 1024 * 1024 }, 'memory').documentBytes, 25 * 1024 * 1024);
  assert.throws(() => P.normalizeProject({ kind: 'github', scope: 'memory', location: 'openai/example' }), /local folder/i);
  assert.equal(P.hardReason('handbook.pdf', false, true), null);
  assert.match(P.hardReason('handbook.pdf'), /unsupported/i);
});

test('protected folder browser returns only bounded regular child directories', async t => {
  const root = await temporary('browser');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await Promise.all([
    fs.mkdir(path.join(root, 'Zulu')),
    fs.mkdir(path.join(root, 'Alpha')),
    fs.mkdir(path.join(root, '.ssh')),
    fs.mkdir(path.join(root, 'node_modules')),
    fs.writeFile(path.join(root, 'not-a-folder.txt'), 'This file must never appear in the folder list.'),
  ]);
  let linked = false;
  try { await fs.symlink(path.join(root, 'Alpha'), path.join(root, 'Linked'), 'junction'); linked = true; } catch (_) { /* Symlink creation is optional on locked-down Windows hosts. */ }

  const result = await listMemoryFolders({ path: root });
  assert.equal(result.path, await fs.realpath(root));
  assert.equal(result.parent, path.dirname(await fs.realpath(root)));
  assert.deepEqual(result.directories.map(directory => directory.name), ['Alpha', 'Zulu']);
  assert.equal(result.truncated, false);
  assert.ok(Array.isArray(result.roots));
  if (linked) assert.ok(!result.directories.some(directory => directory.name === 'Linked'));
  await assert.rejects(() => listMemoryFolders({ path: 'relative/folder' }), /absolute local folder/i);
  const rootView = await listMemoryFolders({});
  assert.equal(rootView.path, '');
  assert.deepEqual(rootView.directories, rootView.roots);
});

test('local memory indexing extracts rich documents while enforcing limits and secret exclusions', async t => {
  const root = await temporary('index');
  const cache = await temporary('cache');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cache, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(root, 'notes.md'), '# Garden plan\nRosemary is planted beside the west fence.');
  await fs.writeFile(path.join(root, 'manual.pdf'), Buffer.from('%PDF-test'));
  await fs.writeFile(path.join(root, 'brief.docx'), Buffer.from('PK-test'));
  await fs.writeFile(path.join(root, 'confidential.pdf'), Buffer.from('%PDF-secret'));
  await fs.writeFile(path.join(root, 'too-big.txt'), Buffer.alloc(1025, 65));
  await fs.writeFile(path.join(root, 'unsupported.rtf'), 'not supported');
  await fs.mkdir(path.join(root, '.ssh'));
  await fs.writeFile(path.join(root, '.ssh', 'notes.txt'), 'private folder content');

  let linked = false;
  try { await fs.symlink(path.join(root, 'notes.md'), path.join(root, 'notes-link.md'), 'file'); linked = true; } catch (_) { /* Optional on Windows. */ }
  const extracted = [];
  const config = P.normalizeProject({ kind: 'local', scope: 'memory', location: root, name: 'Garden memory',
    limits: { files: 20, fileBytes: 1024, totalBytes: 16 * 1024 } });
  const snapshot = await localIndex(config, { cacheRoot: cache, extractDocument: async (_buffer, extension, file) => {
    extracted.push({ extension, file });
    if (file === 'confidential.pdf') return 'api_key = "abcdefghijklmnop"';
    if (extension === '.pdf') return 'PDF field guide: water rosemary on Tuesday.';
    return 'DOCX planting note: use the west garden bed.';
  } });

  assert.equal(snapshot.scope, 'memory');
  assert.deepEqual(snapshot.files.map(file => file.path), ['brief.docx', 'manual.pdf', 'notes.md']);
  assert.deepEqual(extracted.map(item => item.file), ['brief.docx', 'confidential.pdf', 'manual.pdf']);
  assert.ok(snapshot.files.every(file => file.sections.length > 0));
  assert.ok(snapshot.omitted.some(item => item.path === 'confidential.pdf' && /credential/i.test(item.reason)));
  assert.ok(snapshot.omitted.some(item => item.path === 'too-big.txt' && /size limit/i.test(item.reason)));
  assert.ok(snapshot.omitted.some(item => item.path === '.ssh' && /private configuration/i.test(item.reason)));
  if (linked) assert.ok(snapshot.omitted.some(item => item.path === 'notes-link.md' && /symlink/i.test(item.reason)));
});

test('memory rich-document raw and extracted limits are independent and bounded', async t => {
  const defaultRoot = await temporary('document-default');
  const cappedRoot = await temporary('document-capped');
  const cache = await temporary('document-cache');
  t.after(async () => {
    await fs.rm(defaultRoot, { recursive: true, force: true });
    await fs.rm(cappedRoot, { recursive: true, force: true });
    await fs.rm(cache, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(defaultRoot, 'over-one-megabyte.pdf'), Buffer.alloc(1024 * 1024 + 1, 80));
  const defaultConfig = P.normalizeProject({ kind: 'local', scope: 'memory', location: defaultRoot, name: 'Default document limit' });
  const accepted = await localIndex(defaultConfig, { cacheRoot: cache, extractDocument: async () => 'Small extracted text remains safely bounded.' });
  assert.deepEqual(accepted.files.map(file => file.path), ['over-one-megabyte.pdf']);

  await fs.writeFile(path.join(cappedRoot, 'raw-over-limit.pdf'), Buffer.alloc(1024 * 1024 + 1, 80));
  await fs.writeFile(path.join(cappedRoot, 'text-over-limit.docx'), Buffer.from('PK-test'));
  const extracted = [];
  const cappedConfig = P.normalizeProject({ kind: 'local', scope: 'memory', location: cappedRoot, name: 'Capped documents',
    limits: { documentBytes: 1024 * 1024, fileBytes: 1024, totalBytes: 16 * 1024 } });
  const rejected = await localIndex(cappedConfig, { cacheRoot: cache, extractDocument: async (_buffer, _extension, file) => {
    extracted.push(file); return 'x'.repeat(1025);
  } });
  assert.deepEqual(extracted, ['text-over-limit.docx']);
  assert.equal(rejected.files.length, 0);
  assert.ok(rejected.omitted.some(item => item.path === 'raw-over-limit.pdf' && /document file size limit/i.test(item.reason)));
  assert.ok(rejected.omitted.some(item => item.path === 'text-over-limit.docx' && /extracted text file size limit/i.test(item.reason)));
});

async function savedRecord(store, { scope, name, alias = '', contribution = '', text, file }) {
  const id = randomUUID();
  const snapshotId = randomUUID();
  const contentHash = P.hash(`${file}:${P.hash(Buffer.from(text))}`);
  const indexedAt = new Date().toISOString();
  const snapshot = { version: 1, scope, indexedAt, revision: { kind: 'working-files', commit: null, contentHash },
    files: [{ path: file, bytes: Buffer.byteLength(text), hash: P.hash(Buffer.from(text)), text, sections: P.sections(text) }],
    omitted: [], stats: { files: 1, bytes: Buffer.byteLength(text), omitted: 0, reasons: {}, listingIncomplete: false } };
  await fs.mkdir(path.join(store, id), { recursive: true });
  await fs.writeFile(path.join(store, id, `${snapshotId}.json`), JSON.stringify(snapshot));
  return { ...P.normalizeProject({ kind: 'local', scope, location: path.join(store, `${scope}-${name}`), name, alias, contribution }), id,
    snapshot: { id: snapshotId, scope, indexedAt, revision: snapshot.revision, stats: snapshot.stats }, error: '' };
}

test('memory stays current and global while interview project snapshots remain project-only', async t => {
  const store = await temporary('service');
  t.after(() => fs.rm(store, { recursive: true, force: true }));
  const memory = await savedRecord(store, { scope: 'memory', name: 'Personal reference', alias: 'shared',
    contribution: 'This description must not be rendered as a candidate contribution.',
    file: 'preferences.md', text: 'Travel preference: use the north parking lot and enter through the garden gate.' });
  const secondMemory = await savedRecord(store, { scope: 'memory', name: 'House notes', alias: 'shared',
    file: 'chores.txt', text: 'Kitchen reminder: compost collection happens on Thursday.' });
  const project = await savedRecord(store, { scope: 'project', name: 'Queue service',
    file: 'architecture.md', text: 'Queue architecture uses a durable SQLite job table.' });
  await fs.writeFile(path.join(store, 'projects.json'), JSON.stringify({ version: 1, projects: [memory, secondMemory, project] }));

  const service = new ProjectContextService({ directory: store });
  t.after(() => service.close());
  await service.ready;
  service.worker = task => ({ promise: retrieveProjects(task.projects, task.question, task.recent, task.budget, { mode: task.mode }), cancel() {} });
  assert.deepEqual(service.state().projects.map(item => item.scope), ['memory', 'memory', 'project']);
  assert.deepEqual((await service.sessionSources()).map(item => item.id), [project.id]);
  await assert.rejects(() => service.sessionSources([memory.id]), /included automatically/i);

  const memoryResult = await service.retrieveMemory('Implement a function for the parking procedure');
  assert.equal(memoryResult.sources[0].projectId, memory.id);
  assert.equal(memoryResult.sources[0].scope, 'memory');
  assert.match(memoryResult.context, /north parking lot/i);
  assert.doesNotMatch(memoryResult.context, /Candidate-stated contribution/i);

  const ambiguous = await service.retrieveMemory('What does shared say about an unknown subject?');
  assert.equal(ambiguous.clarification, undefined);
  assert.doesNotMatch(ambiguous.context, /No matching implementation/i);

  const projectResult = await service.retrieve('How does the queue architecture persist jobs?');
  assert.ok(projectResult.sources.length > 0);
  assert.ok(projectResult.sources.every(source => source.scope === 'project'));
  assert.doesNotMatch(projectResult.context, /north parking lot/i);
});
