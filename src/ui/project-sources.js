(function installProjectSources(root) {
  'use strict';
  function render(host, metadata = {}) {
    host.replaceChildren(); host.classList.add('project-source-host');
    const sources = Array.isArray(metadata.sources) ? metadata.sources.slice(0, 6) : [];
    if (!sources.length && !(metadata.contextNotices || metadata.notices || []).length && !(metadata.contextLabel || metadata.label)) return;
    const label = document.createElement('span'); label.className = 'project-context-label'; label.textContent = metadata.contextLabel || metadata.label || ''; host.append(label);
    const notices = metadata.contextNotices || metadata.notices || [];
    if (!sources.length && !notices.length) return;
    const button = document.createElement('button'); button.type = 'button'; button.className = 'source-toggle'; button.textContent = `Sources (${sources.length})`; button.setAttribute('aria-expanded', 'false');
    const panel = document.createElement('div'); panel.className = 'project-source-panel'; panel.hidden = true;
    button.addEventListener('click', event => { event.stopPropagation(); panel.hidden = !panel.hidden; button.setAttribute('aria-expanded', String(!panel.hidden)); });
    for (const notice of notices) { const node = document.createElement('p'); node.className = 'project-notice'; node.textContent = notice; panel.append(node); }
    const excerpt = document.createElement('pre'); excerpt.className = 'project-source-excerpt'; excerpt.hidden = true;
    for (const source of sources) {
      const item = document.createElement('button'); item.type = 'button'; item.className = 'project-source-item';
      item.textContent = `[${source.id}] ${source.projectName} · ${source.path}:${source.startLine}-${source.endLine}`;
      item.addEventListener('click', event => {
        event.stopPropagation(); excerpt.hidden = false;
        excerpt.textContent = `${source.path}\nRevision: ${String(source.revision).slice(0, 12)} · ${new Date(source.indexedAt).toLocaleString()}\n\n` +
          String(source.text || '').split('\n').map((line, index) => `${source.startLine + index}  ${line}`).join('\n') + (source.truncated ? '\n[Excerpt shortened]' : '');
      }); panel.append(item);
    }
    panel.append(excerpt); host.append(button, panel);
  }
  root.ProjectSources = { render };
  document.addEventListener('DOMContentLoaded', () => {
    const host = document.getElementById('answerContext');
    const chat = document.getElementById('chatContext');
    if (host) {
      root.electronAPI?.onAnswerContext?.(metadata => { if (metadata.target !== 'chat' && metadata.display !== false) render(host, metadata); });
      root.electronAPI?.onSessionCleared?.(() => render(host));
    }
    if (chat) {
      root.electronAPI?.onAnswerContext?.(metadata => { if (metadata.target === 'chat') render(chat, metadata); });
      root.electronAPI?.onSessionCleared?.(() => render(chat));
    }
  });
})(window);
