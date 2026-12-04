'use strict';
document.addEventListener('DOMContentLoaded', () => {
  const host = document.getElementById('answerQueueBar'); if (!host) return;
  let state = null;
  const reading = document.createElement('div'); reading.className = 'answer-queue-question';
  const status = document.createElement('div'); status.className = 'answer-queue-status'; status.setAttribute('role', 'status');
  const actions = document.createElement('div'); actions.className = 'answer-queue-actions';
  const button = (label, action) => { const node = document.createElement('button'); node.type = 'button'; node.textContent = label;
    node.addEventListener('click', event => { event.stopPropagation(); Promise.resolve(action()).catch(() => { status.textContent = 'Please try again.'; }); }); actions.append(node); return node; };
  const previous = button('Previous answer', () => { const index = state.answers.findIndex(answer => answer.id === state.current?.id); return window.electronAPI.selectAnswerView(state.answers[Math.max(0, index - 1)]?.id); });
  const nextAnswer = button('Next answer', () => { const index = state.answers.findIndex(answer => answer.id === state.current?.id); return window.electronAPI.selectAnswerView(state.answers[index + 1]?.id); });
  const cancel = button('Cancel request', () => window.electronAPI.cancelAnswerQuestion(state.latest?.id));
  button('Solve screen problem', () => window.electronAPI.solveScreenProblem());
  const latest = button('Show latest', () => window.electronAPI.selectAnswerView(state.latest?.id, { live: true }));
  host.append(reading, status, actions);
  const labels = { heard: 'Question heard', queued: 'Question heard · queued', preparing: 'Preparing answer', capturing: 'Adding screenshot to question', answering: 'Answering', ready: 'Answer ready', failed: 'Request failed', cancelled: 'Request cancelled', replaced: 'Request replaced' };
  function render(next = state) {
    if (!next) return; state = next; host.hidden = !state.current && !state.latest;
    const current = state.current, incoming = state.latest;
    reading.textContent = current ? `${current.ready ? 'Reading' : 'Current question'}: ${current.question}` : '';
    const working = incoming && !['ready', 'failed', 'cancelled', 'replaced'].includes(incoming.phase);
    const elapsed = working ? ` · ${Math.max(0, Math.floor((Date.now() - incoming.startedAt) / 1000))}s` : '';
    const profile = incoming?.profile ? ` · ${incoming.profile}${incoming.model ? ` · ${incoming.model}` : ''}${incoming.reasoningEffort ? ` / ${incoming.reasoningEffort}` : ''}` : '';
    const loadingLabel = document.getElementById('answerLoadingLabel');
    if (loadingLabel && current) {
      loadingLabel.textContent = labels[current.phase] || 'Analyzing';
      document.querySelector('#loading .dots-container').style.display = ['cancelled', 'replaced'].includes(current.phase) ? 'none' : '';
    }
    status.textContent = incoming ? `${state.followingLatest === false ? 'Browsing history · ' : 'Live · '}${labels[incoming.phase] || incoming.phase}${elapsed}${profile}${incoming.id !== current?.id ? `: ${incoming.question}` : ''}` : '';
    const newest = incoming?.ready ? incoming : null;
    latest.disabled = state.followingLatest !== false && (!newest || newest.id === current?.id);
    latest.textContent = newest && newest.id !== current?.id ? 'Show latest · ready' : 'Show latest';
    previous.disabled = state.answers.findIndex(answer => answer.id === current?.id) <= 0;
    const currentIndex = state.answers.findIndex(answer => answer.id === current?.id);
    nextAnswer.disabled = currentIndex < 0 || currentIndex >= state.answers.length - 1;
    cancel.hidden = !working;
  }
  window.electronAPI.onAnswerViewState?.(render);
  window.electronAPI.getAnswerView?.().then(render).catch(() => {});
  setInterval(() => { if (state && !document.hidden) render(); }, 1000);
});
