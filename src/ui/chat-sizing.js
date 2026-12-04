(() => {
  'use strict';
  const api = window.electronAPI;
  const messages = document.getElementById('chatMessages');
  const container = document.getElementById('chatContainer');
  const grip = document.getElementById('chatResizeGrip');
  const fit = document.getElementById('chatFitButton');
  if (!api?.resizeChatWindow || !messages || !container || !grip || !fit) return;

  let autoSize = true;
  let drag = null;
  let timer = null;
  let frame = null;
  let pending = null;
  let lastHeight = 0;
  let lastWidth = 0;
  const pointerPosition = event => {
    const scale = window.outerWidth / window.innerWidth || 1;
    return { x: window.screenX + event.clientX * scale, y: window.screenY + event.clientY * scale };
  };
  const updateMode = value => {
    autoSize = value;
    fit.setAttribute('aria-pressed', String(value));
    fit.textContent = value ? 'Auto fit on' : 'Fit chat';
  };
  const request = value => {
    pending = value;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      const next = pending;
      pending = null;
      api.resizeChatWindow(next).catch(() => {});
    });
  };
  const chromeHeight = () => 2 + ['.chat-header', '.chat-input', '#chatContext', '#answerQueueBar', '#sessionExportStatus'].reduce(
    (height, selector) => height + (document.querySelector(selector)?.getBoundingClientRect().height || 0), 0);
  const measure = mode => {
    if (drag) return;
    // Sum content, not scrollHeight: a filled viewport would otherwise count
    // empty space as new content and grow on every ResizeObserver callback.
    const style = getComputedStyle(messages);
    let contentHeight = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    for (const child of messages.children) {
      const childStyle = getComputedStyle(child);
      if (childStyle.display === 'none' || childStyle.position === 'absolute') continue;
      contentHeight += child.getBoundingClientRect().height +
        parseFloat(childStyle.marginTop || 0) + parseFloat(childStyle.marginBottom || 0);
    }
    const controlsHeight = chromeHeight();
    const height = Math.ceil(contentHeight + controlsHeight + 2);
    const width = window.innerWidth;
    if (mode !== 'fit' && height === lastHeight && width === lastWidth) return;
    lastHeight = height;
    lastWidth = width;
    request({ mode, height, minHeight: Math.ceil(controlsHeight + 80) });
  };
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => { timer = null; measure('auto'); }, 100);
  };
  new MutationObserver(schedule).observe(messages, { childList: true, subtree: true, characterData: true });
  messages.addEventListener('load', schedule, true);
  messages.addEventListener('toggle', schedule, true);
  document.fonts?.ready.then(schedule);
  const observer = new ResizeObserver(schedule);
  observer.observe(document.querySelector('.chat-input'));
  observer.observe(document.querySelector('.chat-header'));
  observer.observe(document.getElementById('chatContext'));
  if (document.getElementById('answerQueueBar')) observer.observe(document.getElementById('answerQueueBar'));
  if (document.getElementById('sessionExportStatus')) observer.observe(document.getElementById('sessionExportStatus'));
  window.addEventListener('resize', schedule);
  api.onChatWindowShown?.(() => { lastHeight = 0; schedule(); });
  fit.addEventListener('click', () => { updateMode(true); measure('fit'); });
  grip.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    updateMode(false);
    drag = { id: event.pointerId, ...pointerPosition(event),
      width: window.innerWidth, height: window.innerHeight, scale: window.outerWidth / window.innerWidth || 1 };
    request({ mode: 'manual', width: drag.width, height: drag.height, minHeight: Math.ceil(chromeHeight() + 80) });
    grip.setPointerCapture(event.pointerId);
  });
  grip.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    const point = pointerPosition(event);
    request({ mode: 'manual', width: Math.max(1, drag.width + (point.x - drag.x) / drag.scale),
      height: Math.max(1, drag.height + (point.y - drag.y) / drag.scale), minHeight: Math.ceil(chromeHeight() + 80) });
  });
  const endDrag = event => {
    if (!drag || event.pointerId !== drag.id) return;
    drag = null;
    if (grip.hasPointerCapture(event.pointerId)) grip.releasePointerCapture(event.pointerId);
  };
  grip.addEventListener('pointerup', endDrag);
  grip.addEventListener('pointercancel', endDrag);
  grip.addEventListener('lostpointercapture', () => { drag = null; });
  updateMode(true);
  window.fitChatToContent = () => { updateMode(true); measure('fit'); };
  schedule();
})();
