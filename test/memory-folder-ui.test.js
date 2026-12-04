'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Element {
  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase(); this.children = []; this.listeners = {}; this.attributes = {};
    this.textContent = ''; this.value = ''; this.hidden = false; this.disabled = false; this.className = '';
    this.classList = { add: value => { this.className += ` ${value}`; }, toggle() {} };
  }
  append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } }
  replaceChildren(...children) { this.children = []; this.textContent = ''; this.append(...children); }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  dispatchEvent(event) { this.listeners[event.type]?.(event); }
  querySelector(selector) { return this.children.find(child => selector[0] === '.' && child.className.split(' ').includes(selector.slice(1))); }
}

function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

function setup(api = {}) {
  const context = vm.createContext({ Event, window: { electronAPI: api }, document: {
    addEventListener() {}, createElement: tag => new Element(tag), createTextNode: text => Object.assign(new Element('#text'), { textContent: text }),
  } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/ui/project-settings.js'), 'utf8') + '\nglobalThis.UI = ProjectSettings;', context);
  const ui = Object.create(context.UI.prototype), nodes = {};
  for (const id of ['memoryFolderBrowser', 'memoryFolderChoose', 'memoryFolderUp', 'memoryFolderOpen', 'memoryFolderPaste', 'memoryFolderRoots', 'memoryFolderDirectories', 'memoryFolderStatus',
    'projectStatus', 'projectForm', 'projectFormTitle', 'projectFormHint', 'projectFilesLimit', 'projectFilesValue', 'projectFileLimit', 'projectFileValue', 'projectTotalLimit', 'projectTotalValue', 'projectList', 'projectJobs']) nodes[id] = new Element();
  ui.fields = {}; ui.fieldLabels = {};
  for (const key of ['location', 'name', 'alias', 'contribution', 'branch', 'includePaths', 'excludePaths']) {
    const field = new Element('input'), row = new Element(), box = new Element();
    row.append(field); box.append(row); ui.fields[key] = field; ui.fieldLabels[key] = new Element('label');
  }
  Object.assign(ui, { root: { querySelector: selector => nodes[selector.slice(1)] }, folderRequest: 0, folderListing: null, folderLoading: false,
    folderPath: new Element('input'), folderSelectButton: new Element('button'), indexButton: new Element('button'), typing: { stop() {}, reset() {} },
    state: { projects: [], jobs: [] }, pages: new Map(), excluded: new Map(), resize() {}, kind: 'local', scope: 'memory' });
  return { ui, nodes };
}

function listing(folderPath, extra = {}) {
  return { success: true, path: folderPath, parent: 'C:\\', roots: [{ name: 'C:', path: 'C:\\' }], directories: [], truncated: false, ...extra };
}

test('folder browser renders directory names as text and choosing only fills the review form', async () => {
  const requests = [];
  const unsafeName = '<img src=x onerror=alert(1)>';
  const { ui, nodes } = setup({ listMemoryFolders: async request => { requests.push(request); return listing('C:\\Memory', { directories: [{ name: unsafeName, path: 'C:\\Memory\\child' }] }); } });
  let indexed = false;
  ui.prepare = () => { indexed = true; };
  await ui.browseFolders('C:\\Memory');
  assert.equal(requests[0].path, 'C:\\Memory');
  assert.equal(nodes.memoryFolderDirectories.children[0].textContent, unsafeName);
  assert.equal(nodes.memoryFolderChoose.disabled, false);
  assert.equal(ui.indexButton.disabled, true);
  ui.chooseFolder();
  assert.equal(ui.fields.location.value, 'C:\\Memory');
  assert.equal(nodes.memoryFolderBrowser.hidden, true);
  assert.equal(ui.indexButton.disabled, false);
  assert.equal(indexed, false);
  assert.match(nodes.projectStatus.textContent, /Index & review/);
});

test('newer folder navigation wins and closing cancels outstanding folder results', async () => {
  const first = deferred(), second = deferred();
  const { ui, nodes } = setup({ listMemoryFolders: request => request.path === 'C:\\first' ? first.promise : second.promise });
  const earlier = ui.browseFolders('C:\\first'), later = ui.browseFolders('C:\\second');
  second.resolve(listing('C:\\second')); await later;
  first.resolve(listing('C:\\first')); await earlier;
  assert.equal(ui.folderPath.value, 'C:\\second');
  assert.equal(ui.folderListing.path, 'C:\\second');
  const pending = deferred();
  const closed = setup({ listMemoryFolders: () => pending.promise });
  const load = closed.ui.browseFolders('C:\\closed');
  closed.ui.closeFolderBrowser(); pending.resolve(listing('C:\\closed')); await load;
  assert.equal(closed.ui.folderListing, null);
  assert.equal(closed.nodes.memoryFolderDirectories.children.length, 0);
  assert.equal(nodes.memoryFolderChoose.disabled, false);
});

test('editing a displayed path cannot select the previous folder until Open path succeeds', async () => {
  const { ui, nodes } = setup({ listMemoryFolders: async () => listing('C:\\loaded') });
  await ui.browseFolders('C:\\loaded');
  ui.folderPath.value = 'C:\\different'; ui.updateFolderControls(); ui.chooseFolder();
  assert.equal(nodes.memoryFolderChoose.disabled, true);
  assert.equal(ui.fields.location.value, '');
});

test('folder errors and partial listings remain visible without enabling an invalid choice', async () => {
  const { ui, nodes } = setup({ listMemoryFolders: async () => ({ success: false, error: 'Permission denied' }) });
  await ui.browseFolders('C:\\private');
  assert.equal(nodes.memoryFolderStatus.textContent, 'Permission denied');
  assert.equal(nodes.memoryFolderChoose.disabled, true);
  const partial = setup({ listMemoryFolders: async () => listing('C:\\large', { truncated: true }) });
  await partial.ui.browseFolders('C:\\large');
  assert.match(partial.nodes.memoryFolderStatus.textContent, /Only part/);
});

test('memory form and preparation preserve scope, notes, and reviewed exclude rules', async () => {
  const { ui, nodes } = setup();
  ui.form('local', null, 'memory');
  assert.equal(ui.scope, 'memory');
  assert.equal(ui.fieldLabels.contribution.textContent, 'Notes / purpose (optional)');
  assert.equal(ui.fields.alias.parentElement.parentElement.hidden, true);
  ui.fields.location.value = 'C:\\Knowledge'; ui.fields.contribution.value = 'Product questions'; ui.fields.excludePaths.value = 'private/**\nold.txt';
  let captured;
  ui.call = async (method, input) => { assert.equal(method, 'prepareProject'); captured = input; return { success: true }; };
  ui.load = async () => {};
  await ui.prepare();
  assert.equal(captured.kind, 'local'); assert.equal(captured.scope, 'memory'); assert.equal(captured.contribution, 'Product questions');
  assert.deepEqual(Array.from(captured.excludePaths), ['private/**', 'old.txt']);
  assert.equal(nodes.projectForm.hidden, true);
  assert.match(nodes.projectStatus.textContent, /Use memory/);
  ui.form('github');
  assert.equal(ui.scope, 'project'); assert.equal(ui.folderSelectButton.hidden, true);
});

test('memory review keeps explicit Use memory and passes excluded paths to the existing commit API', async () => {
  const { ui } = setup(), card = new Element();
  const job = { id: 'job1', name: 'Knowledge', scope: 'memory', report: { files: [{ path: 'notes.md' }, { path: 'skip.txt' }], stats: { omitted: 0, reasons: {} }, omitted: [] } };
  ui.excluded.set(job.id, new Set(['skip.txt']));
  let called;
  ui.call = async (method, input) => { called = { method, input }; };
  ui.reviewCard(card, job);
  const actionGroup = card.children.find(child => child.className === 'project-actions');
  const use = actionGroup.children.find(child => child.textContent === 'Use memory');
  assert.ok(use);
  assert.equal(called, undefined);
  use.listeners.click({ stopPropagation() {} }); await Promise.resolve(); await Promise.resolve();
  assert.equal(called.method, 'useProject'); assert.equal(called.input.jobId, 'job1');
  assert.deepEqual(Array.from(called.input.excluded), ['skip.txt']);
});

function constructUI(api) {
  const root = new Element(), nodes = {};
  Object.defineProperty(root, 'innerHTML', { set(html) {
    for (const match of html.matchAll(/<([a-z0-9]+)\b[^>]*\bid="([^"]+)"[^>]*>/gi)) {
      const node = new Element(match[1]); node.id = match[2]; node.hidden = /\bhidden\b/.test(match[0]);
      const value = match[0].match(/\bvalue="([^"]*)"/); if (value) node.value = value[1];
      const parent = new Element(); parent.append(node); nodes[node.id] = node;
    }
  } });
  root.querySelector = selector => nodes[selector.slice(1)];
  const document = { addEventListener() {}, getElementById: () => root, createElement: tag => new Element(tag), createTextNode: text => Object.assign(new Element('#text'), { textContent: text }) };
  const window = { electronAPI: { onProjectContextChanged() {}, getProjectSettings: async () => ({ success: true, state: { projects: [], jobs: [] } }), ...api }, ProjectFieldTyping: class {
    constructor(host, fields) { this.fields = fields; }
    stop() {} reset() {}
    async paste(field) { const result = await window.electronAPI.readClipboardText(); if (!result.success) throw new Error(result.error); field.value = result.text; field.dispatchEvent(new Event('input')); }
  } };
  const context = vm.createContext({ Event, window, document });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/ui/project-settings.js'), 'utf8') + '\nglobalThis.UI = ProjectSettings;', context);
  return { ui: new context.UI(), nodes };
}

async function click(button) { button.listeners.click({ stopPropagation() {} }); await new Promise(resolve => setImmediate(resolve)); }

test('complete Paste folder path, Index & review, and Use memory flow preserves quoted paths and exclusions', async () => {
  const calls = [], quotedPath = '"C:\\User docs\\Knowledge"';
  const state = { projects: [], jobs: [] };
  const { ui, nodes } = constructUI({
    readClipboardText: async () => ({ success: true, text: quotedPath }),
    getProjectSettings: async () => ({ success: true, state }),
    prepareProject: async input => {
      calls.push({ method: 'prepareProject', input });
      state.jobs = [{ id: 'memory-job', scope: input.scope, name: 'Knowledge', status: 'review', report: { files: [{ path: 'notes.md' }, { path: 'private.txt' }], stats: { omitted: 0, reasons: {} }, omitted: [] } }];
      return { success: true, state };
    },
    useProject: async input => { calls.push({ method: 'useProject', input }); state.jobs = []; return { success: true, state }; },
  });
  await click(nodes.memoryAddActions.children.find(button => button.textContent === 'Paste folder path'));
  assert.equal(ui.fields.location.value, quotedPath);
  assert.equal(ui.fields.location.readOnly, true);
  assert.equal(ui.fields.location.tabIndex, -1);
  assert.equal(calls.length, 0);
  await click(ui.indexButton);
  assert.equal(calls[0].method, 'prepareProject'); assert.equal(calls[0].input.scope, 'memory'); assert.equal(calls[0].input.location, quotedPath);
  const card = nodes.projectJobs.children[0], files = card.children.find(child => child.className === 'project-file-list');
  const excluded = files.children[1].children[0]; excluded.checked = false; excluded.listeners.change();
  const actions = card.children.find(child => child.className === 'project-actions');
  await click(actions.children.find(button => button.textContent === 'Use memory'));
  assert.equal(calls[1].method, 'useProject'); assert.deepEqual(Array.from(calls[1].input.excluded), ['private.txt']);
  assert.match(nodes.projectStatus.textContent, /Memory saved locally/);
});

test('in-app Select folder navigates child and parent folders and requires a separate indexing action', async () => {
  const requests = [];
  const { ui, nodes } = constructUI({ listMemoryFolders: async input => {
    requests.push(input.path || 'default');
    const current = input.path || 'C:\\';
    return listing(current, { parent: current === 'C:\\' ? null : 'C:\\', directories: current === 'C:\\' ? [{ name: 'Knowledge', path: 'C:\\Knowledge' }] : [] });
  } });
  await click(nodes.memoryAddActions.children.find(button => button.textContent === 'Select folder'));
  assert.equal(nodes.memoryFolderBrowser.hidden, false);
  assert.equal(nodes.memoryFolderUp.disabled, true);
  await click(nodes.memoryFolderDirectories.children[0]);
  assert.equal(ui.folderPath.value, 'C:\\Knowledge'); assert.equal(nodes.memoryFolderUp.disabled, false);
  await click(nodes.memoryFolderUp);
  assert.equal(ui.folderPath.value, 'C:\\');
  await click(nodes.memoryFolderDirectories.children[0]);
  await click(nodes.memoryFolderChoose);
  assert.equal(ui.fields.location.value, 'C:\\Knowledge'); assert.equal(nodes.memoryFolderBrowser.hidden, true);
  assert.deepEqual(requests, ['default', 'C:\\Knowledge', 'C:\\', 'C:\\Knowledge']);
  assert.equal(nodes.projectJobs.children.length, 0);
});
