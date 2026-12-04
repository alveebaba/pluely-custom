'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Worker } = require('node:worker_threads');
const P = require('./project-policy');
const ID = /^[0-9a-f-]{36}$/;
class ProjectContextService extends EventEmitter {
  constructor({ directory }) {
    super(); this.directory = path.resolve(directory); this.records = [];
    this.jobs = new Map(); this.workers = new Set(); this.readers = new Set(); this.queue = Promise.resolve(); this.pins = null;
    this.ready = this.load().catch(() => { this.loadError = 'Project storage is unavailable. Check the app data folder.'; });
  }
  async load() {
    await fs.mkdir(this.directory, { recursive: true });
    // Retired app-owned credentials are never read/decrypted or sent again.
    for (const name of ['credentials.json', 'credentials.json.tmp']) {
      await fs.unlink(path.join(this.directory, name)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    try {
      const saved = JSON.parse(await fs.readFile(path.join(this.directory, 'projects.json'), 'utf8'));
      if (saved.version !== 1 || !Array.isArray(saved.projects)) throw new Error('Invalid projects');
      for (const record of saved.projects.slice(0, 20)) {
        try {
          if (!ID.test(record.id) || !ID.test(record.snapshot?.id || '') ||
              !/^[a-f0-9]{64}$/i.test(record.snapshot?.revision?.contentHash || '') ||
              !Number.isFinite(Date.parse(record.snapshot?.indexedAt)) ||
              !Number.isInteger(record.snapshot?.stats?.files) || record.snapshot.stats.files < 1) throw new Error('Invalid project record');
          const normalized = P.normalizeProject(record);
          const unverified = normalized.kind === 'github' && record.snapshot.revision.visibility !== 'public';
          this.records.push({ ...normalized, enabled: unverified ? false : normalized.enabled, id: record.id,
            snapshot: { ...record.snapshot, scope: normalized.scope },
            error: unverified ? 'Public access needs verification. Refresh this repository before using it.' : record.error || '' });
        } catch (_) { this.loadError = 'A saved project could not be loaded. Re-add that source.'; }
      }
    } catch (error) { if (error.code !== 'ENOENT') this.loadError = 'Saved project settings could not be read. Re-add the project sources.'; }
    const staging = path.join(this.directory, 'staging');
    for (const id of await fs.readdir(staging).catch(() => [])) {
      if (!ID.test(id)) continue;
      try {
        const owner = JSON.parse(await fs.readFile(path.join(staging, id, 'owner.json'), 'utf8'));
        if (!Number.isInteger(owner.pid) || owner.pid < 1) continue;
        try { process.kill(owner.pid, 0); } catch (error) { if (error.code === 'ESRCH') await this.removeManaged(path.join(staging, id)); }
      } catch (_) { /* Unknown or active drafts are never removed by another app instance. */ }
    }
  }
  snapshotPath(record) { if (!ID.test(record.id) || !ID.test(record.snapshot.id)) throw new Error('Invalid project snapshot.'); return path.join(this.directory, record.id, record.snapshot.id + '.json'); }
  enqueue(action) { const operation = this.queue.then(action); this.queue = operation.catch(() => {}); return operation; }
  async persist(records) {
    const file = path.join(this.directory, 'projects.json'), temp = file + '.tmp';
    try { await fs.writeFile(temp, JSON.stringify({ version: 1, projects: records }), { mode: 0o600 }); await fs.rename(temp, file); }
    catch (_) { await fs.unlink(temp).catch(() => {}); throw new Error('Project settings could not be saved.'); }
    this.records = records; this.notify();
  }
  state() {
    return { projects: this.records.map(record => ({ ...record,
      status: [...this.jobs.values()].some(job => job.existingId === record.id && job.status === 'indexing') ? 'Updating'
        : record.kind === 'github' && record.snapshot.revision.visibility !== 'public' ? 'Public access required'
          : record.error ? 'Offline — using saved context' : 'Ready' })),
      jobs: [...this.jobs.values()].map(({ id, status, progress, error, report, config }) => ({
        id, status, progress, error, report, name: config.name, kind: config.kind, scope: config.scope,
      })), error: this.loadError || '' };
  }
  notify() { this.emit('changed', this.state()); }
  worker(task, { timeoutMs = 600000, progress } = {}) {
    const worker = new Worker(path.join(__dirname, 'project.worker.js'), { workerData: task, name: 'Core Temp Helper Projects',
      stdout: true, stderr: true, resourceLimits: { maxOldGenerationSizeMb: 512 } });
    worker.stdout.resume(); worker.stderr.resume(); this.workers.add(worker);
    let finish;
    const promise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => finish(new Error('Project indexing timed out. Reduce the limits or retry.')), timeoutMs);
      finish = (error, result) => {
        if (settled) return; settled = true; clearTimeout(timer); this.workers.delete(worker); worker.terminate().catch(() => {});
        if (error) reject(error); else resolve(result);
      };
      worker.on('message', message => {
        if (message.progress) progress?.(message.progress);
        else finish(message.success ? null : Object.assign(new Error(message.error || 'The project operation failed.'), { code: message.code }), message.result);
      });
      worker.on('error', () => finish(new Error('The project worker could not finish. Reduce the index limits and retry.')));
      worker.on('exit', () => { if (!settled) finish(new Error('Project operation was interrupted.')); });
    });
    return { promise, cancel: () => finish(new Error('Project indexing cancelled.')) };
  }
  async prepare(input, { autoCommit = false } = {}) {
    await this.ready;
    if (this.closed) throw new Error('Project indexing stopped because the app is closing.');
    if (this.jobs.size >= 10) throw new Error('Use or dismiss an existing review before starting another.');
    if (this.records.length >= 20 && !input.id) throw new Error('Use up to 20 linked projects. Remove one before adding another.');
    if ([...this.jobs.values()].filter(job => job.status === 'indexing').length >= 2) throw new Error('Wait for an index to finish or cancel it first.');
    const config = P.normalizeProject(input);
    const existing = input.id ? this.records.find(record => record.id === input.id) : null;
    if (input.id && !existing) throw new Error('This project is no longer linked.');
    const id = randomUUID(), output = path.join(this.directory, 'staging', id, 'snapshot.json');
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(path.join(path.dirname(output), 'owner.json'), JSON.stringify({ pid: process.pid }));
    const job = { id, config, existingId: existing?.id, status: 'indexing', progress: { visited: 0, included: 0 }, output };
    this.jobs.set(id, job); this.notify();
    const operation = this.worker({ action: 'index', config, output, cacheRoot: this.directory }, {
      progress: value => { job.progress = value; this.notify(); },
    });
    job.cancel = operation.cancel;
    job.done = operation.promise.then(async report => {
      if (job.status === 'cancelled') return;
      job.report = report; job.status = 'review'; this.notify();
      if (autoCommit) await this.commit(id, []);
    }).catch(async error => {
      job.status = job.status === 'cancelled' ? 'cancelled' : 'error'; job.error = error.message; this.notify();
      if (existing && job.status !== 'cancelled') await this.enqueue(async () => {
        await this.persist(this.records.map(record => record.id === existing.id ? { ...record, error: error.message,
          ...(error.code === 'GITHUB_NOT_PUBLIC' ? { enabled: false, snapshot: { ...record.snapshot, revision: { ...record.snapshot.revision, visibility: 'unavailable' } } } : {}) } : record));
        if (error.code === 'GITHUB_NOT_PUBLIC') this.resetSession();
      }).catch(() => {});
    });
    return { jobId: id };
  }
  async commit(jobId, excluded = []) {
    await this.ready;
    return this.enqueue(async () => {
      const job = this.jobs.get(jobId);
      if (!job || job.status !== 'review') throw new Error('Wait for the project review to finish.');
      const old = this.records.find(record => record.id === job.existingId);
      if (job.existingId && !old) throw new Error('This project was removed.');
      const exclusions = P.pathList(excluded);
      const filtered = path.join(path.dirname(job.output), 'filtered.json');
      const report = await this.worker({ action: 'filter', snapshotPath: job.output, excluded: exclusions, output: filtered }).promise;
      const id = old?.id || randomUUID(), version = randomUUID();
      const directory = path.join(this.directory, id); await fs.mkdir(directory, { recursive: true });
      const destination = path.join(directory, version + '.json');
      await fs.rename(filtered, destination);
      const record = { ...job.config, id, excludePaths: [...new Set([...job.config.excludePaths, ...exclusions])],
        snapshot: { id: version, scope: report.scope || job.config.scope, indexedAt: report.indexedAt, revision: report.revision, stats: report.stats }, error: '' };
      try {
        await this.persist([...this.records.filter(item => item.id !== id), record]);
      } catch (error) { await fs.unlink(destination).catch(() => {}); throw error; }
      this.jobs.delete(jobId); this.resetSession(); await this.removeManaged(path.dirname(job.output)); this.notify();
      await Promise.allSettled([...this.readers]);
      for (const file of await fs.readdir(directory)) {
        if (file !== version + '.json' && ID.test(file.replace(/\.json$/, '')) && file.endsWith('.json')) await fs.unlink(path.join(directory, file)).catch(() => {});
      }
      return this.state();
    });
  }
  async review(id) {
    await this.ready;
    if (this.jobs.size >= 10) throw new Error('Use or dismiss an existing review before opening another.');
    const record = this.records.find(record => record.id === id); if (!record) throw new Error('Project not found.');
    if (record.kind === 'github' && record.snapshot.revision.visibility !== 'public') throw new Error('Refresh this repository to verify public access before reviewing it.');
    const jobId = randomUUID(), output = path.join(this.directory, 'staging', jobId, 'snapshot.json');
    await fs.mkdir(path.dirname(output), { recursive: true }); await fs.copyFile(this.snapshotPath(record), output);
    await fs.writeFile(path.join(path.dirname(output), 'owner.json'), JSON.stringify({ pid: process.pid }));
    const report = await this.worker({ action: 'review', snapshotPath: output }).promise;
    const job = { id: jobId, config: P.normalizeProject(record), existingId: id, output, report, status: 'review' };
    this.jobs.set(jobId, job); this.notify(); return { jobId };
  }
  async excerpt(jobId, file) {
    const job = this.jobs.get(jobId); if (!job || job.status !== 'review') throw new Error('Open a project review first.');
    return this.worker({ action: 'excerpt', snapshotPath: job.output, file: P.relativePath(file) }).promise;
  }
  async refresh(id) {
    await this.ready;
    const record = this.records.find(record => record.id === id); if (!record) throw new Error('Project not found.');
    try { return await this.prepare(record, { autoCommit: true }); }
    catch (error) {
      await this.enqueue(() => this.persist(this.records.map(item => item.id === id ? { ...item, error: error.message } : item)));
      throw error;
    }
  }
  refreshAll() {
    if (this.refreshAllPromise) return this.refreshAllPromise;
    this.refreshAllPromise = (async () => {
      await this.ready;
      await Promise.allSettled([...this.jobs.values()].filter(job => job.status === 'indexing').map(job => job.done));
      for (const id of this.records.filter(record => record.enabled).map(record => record.id)) {
        if (this.closed) break;
        try { const { jobId } = await this.refresh(id); await this.jobs.get(jobId)?.done; }
        catch (_) { /* Each project's error and cached status are already surfaced. */ }
      }
      this.resetSession(); return this.state();
    })().finally(() => { this.refreshAllPromise = null; });
    return this.refreshAllPromise;
  }
  async enabled(id, value) {
    await this.ready;
    const record = this.records.find(item => item.id === id);
    if (value && record?.kind === 'github' && record.snapshot.revision.visibility !== 'public') throw new Error('Refresh this repository to verify public access before using it.');
    await this.enqueue(() => this.persist(this.records.map(record => record.id === id ? { ...record, enabled: Boolean(value) } : record)));
    this.resetSession(); return this.state();
  }
  async cancel(id) {
    const job = this.jobs.get(id); if (!job) return this.state();
    job.status = 'cancelled'; job.cancel?.(); await job.done; this.jobs.delete(id);
    await this.removeManaged(path.dirname(job.output)); this.notify(); return this.state();
  }
  async removeManaged(target) {
    const absolute = path.resolve(target), prefix = this.directory + path.sep;
    if (!absolute.startsWith(prefix) || absolute === this.directory) throw new Error('Refusing to remove data outside the project cache.');
    const stat = await fs.lstat(absolute).catch(() => null); if (!stat) return;
    if (stat.isSymbolicLink()) await fs.unlink(absolute);
    else {
      const realRoot = await fs.realpath(this.directory), realTarget = await fs.realpath(absolute);
      if (!realTarget.startsWith(realRoot + path.sep)) throw new Error('Project cache path is outside the managed directory.');
      await fs.rm(absolute, { recursive: true, force: true });
    }
  }
  async remove(id) {
    await this.ready;
    if (!ID.test(id) || !this.records.some(record => record.id === id)) throw new Error('Project not found.');
    for (const job of [...this.jobs.values()].filter(job => job.existingId === id)) await this.cancel(job.id);
    await this.enqueue(() => this.persist(this.records.filter(record => record.id !== id)));
    this.resetSession(); await Promise.allSettled([...this.readers]);
    await this.removeManaged(path.join(this.directory, id)); return this.state();
  }
  resetSession() { this.pins = null; }
  async sessionSources(ids = null) {
    await this.ready;
    const selected = ids === null ? this.records.filter(record => record.enabled && record.scope === 'project') : ids.map(id => {
      const record = this.records.find(item => item.id === id); if (!record) throw new Error('A selected project is no longer in Settings.'); return record;
    });
    if (selected.some(record => record.scope === 'memory')) throw new Error('Local memory is included automatically and cannot be pinned to an interview session.');
    return selected.map(record => {
      if (record.kind === 'github' && record.snapshot.revision.visibility !== 'public') throw new Error(`Verify public access to ${record.name} in Settings first.`);
      return { id: record.id, name: record.name, alias: record.alias, contribution: record.contribution, kind: record.kind, scope: record.scope, location: record.location,
        revision: record.snapshot.revision, snapshot: record.snapshot, snapshotPath: this.snapshotPath(record) };
    });
  }
  async retrieveSnapshot(selected, question, recent = '') {
    await this.ready;
    const scoped = selected.filter(project => project.scope !== 'memory');
    const projects = scoped.filter(project => !this.records.some(record => record.kind === 'github' && record.location === project.location && record.snapshot.revision.visibility !== 'public'));
    if (!projects.length) return { sources: [], names: [], context: '', notices: scoped.length ? ['The saved GitHub source no longer has verified public access.'] : [] };
    return this.worker({ action: 'retrieve', projects, question: String(question).slice(0, 6000), recent: String(recent).slice(-6000), budget: 12000 }, { timeoutMs: 30000 }).promise;
  }
  async retrieve(question, recent = '') {
    await this.ready;
    if (!this.pins) this.pins = new Map(this.records.filter(record => record.enabled && record.scope === 'project').map(record => [record.id, record.snapshot]));
    const projects = this.records.filter(record => record.enabled && record.scope === 'project' &&
      (record.kind !== 'github' || record.snapshot.revision.visibility === 'public') && this.pins.has(record.id)).map(record => {
      const pinned = { ...record, snapshot: this.pins.get(record.id) }; return { ...pinned, snapshotPath: this.snapshotPath(pinned) };
    });
    if (!projects.length) return { sources: [], names: [], context: '', notices: this.loadError ? [this.loadError] : [] };
    const operation = this.worker({ action: 'retrieve', projects, question: String(question).slice(0, 6000), recent: String(recent).slice(-6000), budget: 12000 }, { timeoutMs: 30000 }).promise;
    this.readers.add(operation);
    try {
      const result = await operation;
      result.notices = [...(result.notices || []), ...projects.filter(project => project.error).map(project => `${project.name}: using saved context from ${project.snapshot.indexedAt}.`)];
      return result;
    } finally { this.readers.delete(operation); }
  }
  async retrieveMemory(question, recent = '') {
    await this.ready;
    const memories = this.records.filter(record => record.enabled && record.scope === 'memory').map(record => ({
      ...record, contribution: '', snapshotPath: this.snapshotPath(record),
    }));
    if (!memories.length) return { sources: [], names: [], context: '', notices: this.loadError ? [this.loadError] : [] };
    const operation = this.worker({ action: 'retrieve', mode: 'memory', projects: memories, question: String(question).slice(0, 6000),
      recent: String(recent).slice(-6000), budget: 12000 }, { timeoutMs: 30000 }).promise;
    this.readers.add(operation);
    try {
      const result = await operation;
      result.notices = [...(result.notices || []), ...memories.filter(memory => memory.error)
        .map(memory => `${memory.name}: using saved memory from ${memory.snapshot.indexedAt}.`)];
      return result;
    } finally { this.readers.delete(operation); }
  }
  close() { this.closed = true; for (const job of this.jobs.values()) { job.status = 'cancelled'; } for (const worker of this.workers) worker.terminate().catch(() => {}); this.workers.clear(); }
}
module.exports = { ProjectContextService };
