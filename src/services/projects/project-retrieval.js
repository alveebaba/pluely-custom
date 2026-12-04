'use strict';
const fs = require('node:fs/promises');
const { tokens } = require('./project-policy');
const TOPICS = [
  ['auth', 'authenticate', 'authentication', 'authorization', 'login', 'jwt', 'session'],
  ['database', 'storage', 'sqlite', 'postgres', 'sql', 'persistence'],
  ['cache', 'caching', 'redis'], ['test', 'tests', 'testing', 'spec', 'assert'],
  ['error', 'errors', 'exception', 'exceptions', 'retry'],
  ['api', 'endpoint', 'endpoints', 'route', 'routes', 'router'],
];
const normalize = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function namedIn(text, value) { const needle = normalize(value); return needle.length >= 2 && (` ${normalize(text)} `).includes(` ${needle} `); }

async function retrieveProjects(projects, question, recent = '', budget = 12000, { mode = 'project' } = {}) {
  const memoryMode = mode === 'memory';
  const exactNames = projects.filter(project => namedIn(question, project.name));
  const explicit = exactNames.length ? exactNames : projects.filter(project => project.alias && namedIn(question, project.alias));
  if (!memoryMode && explicit.length > 1 && explicit.every(project => !namedIn(question, project.name))) {
    return { sources: [], names: [], context: '', clarification: `Which project do you mean: ${explicit.map(project => project.name).join(' or ')}?` };
  }
  const abstractCoding = /\b(?:solve|leetcode|implement|write an? (?:algorithm|function))\b/i.test(question);
  if (!memoryMode && abstractCoding && !explicit.length && projects.every(project => project.scope !== 'memory') &&
      !/\b(?:my|our|this|that) project\b/i.test(question)) return { sources: [], names: [], context: '' };
  let pool = explicit.length ? explicit : projects;
  if (!explicit.length && /\b(?:that|this|it|earlier|my project)\b/i.test(question)) {
    const recentMatches = projects.filter(project => namedIn(recent, project.name) || (project.alias && namedIn(recent, project.alias)));
    if (recentMatches.length === 1) pool = recentMatches;
  }
  const projectWords = new Set(pool.flatMap(project => tokens(project.name + ' ' + project.alias)));
  let query = tokens(question).filter(word => !projectWords.has(word));
  const overview = /\b(?:overview|architecture|design|built|build|contribution|contribute|describe|notes?|memory|reference|tell me about)\b/i.test(question) || (explicit.length > 0 && !query.length);
  for (const topic of TOPICS) if (topic.some(word => query.includes(word))) query.push(...topic);
  query = [...new Set(query)];
  const candidates = [], notices = [];
  const rank = (a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.section.start - b.section.start;
  for (const project of pool.slice(0, 20)) {
    let snapshot;
    try {
      snapshot = JSON.parse(await fs.readFile(project.snapshotPath, 'utf8'));
      if (snapshot.version !== 1 || !Array.isArray(snapshot.files) || !snapshot.files.every(file =>
        typeof file.path === 'string' && typeof file.text === 'string' && Array.isArray(file.sections) && file.sections.every(section =>
          Number.isInteger(section.start) && Number.isInteger(section.end) && Array.isArray(section.terms)))) throw new Error('Invalid saved index');
    }
    catch (_) { notices.push(`${project.name}: saved context is unavailable.`); continue; }
    for (const file of snapshot.files) {
      const lines = file.text.split('\n');
      const doc = /(?:^|\/)(?:readme|docs?)(?:[./]|$)|\.(?:md|rst|txt|pdf|docx)$/i.test(file.path);
      const test = /(?:test|spec)/i.test(file.path);
      const memory = project.scope === 'memory';
      const pathTerms = tokens(file.path);
      for (const section of file.sections) {
        const matched = query.filter(word => section.terms.includes(word) || pathTerms.includes(word));
        let score = matched.length * (memory ? 3 : doc ? 1 : test ? 2.6 : 3);
        score += query.filter(word => pathTerms.includes(word)).length * 2;
        if (explicit.includes(project) && overview) score += doc && /readme/i.test(file.path) ? 4 : /(?:main|index|app|package|server)/i.test(file.path) ? 3 : 0;
        if (memory && explicit.includes(project) && overview) score += doc ? 3 : 1;
        if (score <= 0) continue;
        const excerpt = lines.slice(section.start - 1, section.end).join('\n');
        candidates.push({ project, path: file.path, text: excerpt.slice(0, 3500), truncated: excerpt.length > 3500,
          section: { start: section.start, end: section.end }, score });
        // Retain only bounded excerpts, not every loaded repository file.
        candidates.sort(rank); if (candidates.length > 48) candidates.length = 48;
      }
    }
  }
  candidates.sort(rank);
  const sources = [], names = memoryMode ? [] : explicit.map(project => project.name), seen = new Set();
  const contribution = project => project.scope === 'memory'
    ? `Notes/purpose for ${project.name}: ${project.contribution.slice(0, 900)}\n`
    : `Candidate-stated contribution to ${project.name}: ${project.contribution.slice(0, 900)}\n`;
  let context = explicit.filter(project => project.contribution).slice(0, 3).map(contribution).join('');
  for (const candidate of candidates) {
    if (sources.length >= 6) break;
    const { project, section } = candidate;
    const key = `${project.id}:${candidate.path}:${section.start}`;
    if (seen.has(key)) continue;
    const id = `P${sources.length + 1}`;
    let text = candidate.text;
    const heading = `\n[${id}] ${project.name} — ${candidate.path}:${section.start}-${section.end}\nRevision: ${project.snapshot.revision.commit || project.snapshot.revision.contentHash}\n`;
    const remaining = budget - context.length - heading.length - 300;
    if (remaining < 150) break;
    const truncated = candidate.truncated || text.length > Math.min(3500, remaining);
    text = text.slice(0, Math.min(3500, remaining));
    if (!names.includes(project.name)) {
      const description = project.contribution ? `\n${contribution(project).slice(0, Math.min(1050, Math.max(0, remaining - text.length)))}\n` : '';
      if (context.length + description.length + heading.length + text.length + 60 <= budget) context += description;
      names.push(project.name);
    }
    context += heading + text + (truncated ? '\n[excerpt shortened]\n' : '\n');
    sources.push({ id, projectId: project.id, projectName: project.name, path: candidate.path,
      startLine: section.start, endLine: section.end, text, truncated,
      revision: project.snapshot.revision.commit || project.snapshot.revision.contentHash,
      indexedAt: project.snapshot.indexedAt, kind: project.kind, scope: project.scope || 'project' });
    seen.add(key);
  }
  if (!memoryMode && explicit.length && !sources.length) {
    const missing = `No matching implementation was found in ${explicit.map(project => project.name).join(', ')}. Do not invent absent behavior. Ask for the relevant file if needed.`;
    context += missing; notices.push(missing);
  }
  return { sources, names, context, notices };
}
module.exports = { retrieveProjects };
