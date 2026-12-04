'use strict';
const EMPTY_RETRIEVAL = Object.freeze({ context: '', sources: [], names: [], notices: [] });

function scopedSources(sources, scope) {
  return (Array.isArray(sources) ? sources : []).map(source => ({ ...source, scope }));
}

function normalizeMemoryResult(result = EMPTY_RETRIEVAL) {
  const value = result && typeof result === 'object' ? result : EMPTY_RETRIEVAL;
  const sources = scopedSources(value.sources, 'memory');
  const citationIds = new Map(sources.map((source, index) => [source.id, `M${index + 1}`]));
  const context = String(value.context || '').replace(/\[([A-Za-z]+\d+)\]/g, (match, id) =>
    citationIds.has(id) ? `[${citationIds.get(id)}]` : match);
  return {
    ...EMPTY_RETRIEVAL,
    ...value,
    context,
    sources: sources.map((source, index) => ({ ...source, id: `M${index + 1}`, scope: 'memory' })),
  };
}

class ContextAssembler {
  constructor({ resume, projects }) { this.resume = resume; this.projects = projects; }
  async assemble({ question, conversationContext = [], session = null, background = null }) {
    const recent = conversationContext.slice(-6).map(entry => entry.text || '').join('\n');
    const [resume, project, memoryResult] = await Promise.all([
      background ? background.resume : this.resume.getContext(),
      background ? this.projects.retrieveSnapshot(background.projects, question, recent) : this.projects.retrieve(question, recent),
      typeof this.projects.retrieveMemory === 'function'
        ? this.projects.retrieveMemory(question, recent)
        : Promise.resolve(EMPTY_RETRIEVAL),
    ]);
    const memory = normalizeMemoryResult(memoryResult);
    const projectSources = scopedSources(project.sources, 'project');
    const hasMemory = Boolean(memory.context || memory.sources.length);
    return { resume, projectContext: project.context || '', memoryContext: memory.context, sources: [...projectSources, ...memory.sources],
      label: [[session?.company, session?.role].filter(Boolean).join(' · ') || session?.title,
        ...(resume ? ['Resume'] : []), ...(project.names || []), ...(hasMemory ? ['Memory'] : [])].filter(Boolean).join(' + '),
      notices: [...(project.notices || []), ...(memory.notices || [])], clarification: project.clarification || null, session,
      profile: background ? { ...background.profile, resume: background.resume || '', jobDescription: session?.jobDescription || '' } : undefined };
  }
  resetSession() { this.projects.resetSession(); }
}
module.exports = { ContextAssembler, normalizeMemoryResult };
