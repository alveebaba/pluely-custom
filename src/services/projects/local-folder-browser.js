'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const P = require('./project-policy');

const MAX_DIRECTORIES = 250;
const MAX_SCANNED_ENTRIES = 2000;

function samePath(left, right) {
  const normalize = value => path.normalize(value).replace(/[\\/]+$/, '').toLowerCase();
  return normalize(left) === normalize(right);
}

async function availableRoots() {
  const candidates = process.platform === 'win32'
    ? Array.from({ length: 26 }, (_, index) => `${String.fromCharCode(65 + index)}:\\`)
    : [path.parse(path.resolve('/')).root];
  const roots = await Promise.all(candidates.map(async candidate => {
    try {
      const stat = await fs.lstat(candidate);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
      const normalized = path.normalize(candidate);
      return { name: process.platform === 'win32' ? normalized.slice(0, 2) : normalized, path: normalized };
    } catch (_) { return null; }
  }));
  return roots.filter(Boolean);
}

async function normalizeDirectory(value) {
  const raw = String(value || '').trim().replace(/^"(.*)"$/, '$1');
  if (!raw || raw.length > 1000 || /[\x00-\x1f]/.test(raw) || !path.isAbsolute(raw)) {
    throw new Error('Choose an absolute local folder path.');
  }
  const requested = path.resolve(raw);
  let stat;
  try { stat = await fs.lstat(requested); }
  catch (_) { throw new Error('That folder is unavailable.'); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Choose a regular local folder, not a link.');
  const real = await fs.realpath(requested).catch(() => '');
  if (!real) throw new Error('That folder is unavailable.');
  const realStat = await fs.lstat(real).catch(() => null);
  if (!realStat?.isDirectory() || realStat.isSymbolicLink()) throw new Error('Choose a regular local folder, not a link.');
  return path.normalize(real);
}

async function childDirectories(directory) {
  const directories = [];
  let scanned = 0;
  let truncated = false;
  let handle;
  try { handle = await fs.opendir(directory); }
  catch (_) { throw new Error('That folder cannot be opened.'); }
  for await (const entry of handle) {
    scanned++;
    if (scanned > MAX_SCANNED_ENTRIES) { truncated = true; break; }
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.') || P.hardReason(entry.name, true)) continue;
    const child = path.join(directory, entry.name);
    const stat = await fs.lstat(child).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    directories.push({ name: entry.name, path: path.normalize(child) });
    if (directories.length > MAX_DIRECTORIES) { truncated = true; break; }
  }
  directories.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }));
  if (directories.length > MAX_DIRECTORIES) directories.length = MAX_DIRECTORIES;
  return { directories, truncated };
}

async function listMemoryFolders({ path: requestedPath } = {}) {
  const roots = await availableRoots();
  if (!requestedPath) return { path: '', parent: null, roots, directories: roots, truncated: false };
  const directory = await normalizeDirectory(requestedPath);
  const root = path.parse(directory).root;
  const parent = samePath(directory, root) ? null : path.dirname(directory);
  const children = await childDirectories(directory);
  return { path: directory, parent, roots, ...children };
}

module.exports = { listMemoryFolders };
