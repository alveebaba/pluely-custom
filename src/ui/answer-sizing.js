(() => {
  'use strict';
  const api = window.electronAPI;
  const main = document.querySelector('.main-container');
  const header = document.querySelector('.window-header');
  const response = document.getElementById('response-content');
  const loading = document.getElementById('loading');
  if (!api?.resizeLlmWindowForContent || !main || !header || !response || !loading) return;

  const number = value => parseFloat(value) || 0;
  const borderHeight = element => {
    const style = getComputedStyle(element);
    return number(style.borderTopWidth) + number(style.borderBottomWidth);
  };
  const panelHeight = (content, viewport) => {
    const style = getComputedStyle(viewport);
    return content.getBoundingClientRect().height + number(style.paddingTop) + number(style.paddingBottom) +
      borderHeight(viewport) + borderHeight(viewport.parentElement);
  };
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  const textWidth = (element, text) => {
    const style = getComputedStyle(element);
    if (!context) return text.length * number(style.fontSize) * 0.6;
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    return context.measureText(text).width;
  };
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  let timer = null, inFlight = false, dirty = false, lastSignature = '';

  function measure() {
    const chrome = header.getBoundingClientRect().height + borderHeight(main);
    let layout, height, preferredWidth;
    if (!loading.classList.contains('hidden')) {
      layout = 'loading'; preferredWidth = 360;
      height = chrome + document.querySelector('.loading-compact').getBoundingClientRect().height + 12;
    } else if (!document.getElementById('split-layout').classList.contains('hidden')) {
      layout = 'split';
      const text = document.getElementById('text-content');
      const code = document.getElementById('code-content');
      height = chrome + Math.max(panelHeight(text, text.parentElement), panelHeight(code, code.parentElement));
      let longest = 0;
      for (const node of code.querySelectorAll('code')) {
        for (const line of node.textContent.split('\n')) {
          longest = Math.max(longest, textWidth(node, line.replace(/\t/g, '    ').slice(0, 100)));
        }
      }
      const detailsOpen = Boolean(text.querySelector('.review-technical-details[open]'));
      preferredWidth = clamp(Math.ceil((longest + 80) / (detailsOpen ? 0.5 : 0.6) + 42),
        detailsOpen ? 1000 : 920, 1080);
    } else {
      layout = 'full';
      const full = document.getElementById('full-markdown');
      height = chrome + panelHeight(full, full.parentElement);
      preferredWidth = clamp(Math.ceil(textWidth(full, full.textContent.slice(0, 160)) + 48), 420, 640);
    }
    const sources = header.querySelector('.project-source-panel:not([hidden])');
    if (sources) {
      // Use scrollable content rather than the popup's viewport-dependent cap.
      height = Math.max(height, chrome + Math.min(420, sources.scrollHeight + borderHeight(sources)) + 12);
      preferredWidth = Math.max(preferredWidth, 520);
    }
    return { layout, height: Math.ceil(height + 2), preferredWidth,
      measuredWidth: window.innerWidth };
  }

  async function fit() {
    timer = null;
    if (inFlight) { dirty = true; return; }
    let request;
    try { request = measure(); }
    catch (error) { console.warn('Could not measure answer layout:', error.message); return; }
    const signature = JSON.stringify(request);
    if (signature === lastSignature) return;
    lastSignature = signature;
    inFlight = true;
    try {
      const result = await api.resizeLlmWindowForContent(request);
      if (!result?.success) lastSignature = '';
    } catch (_) { lastSignature = ''; }
    finally {
      inFlight = false;
      if (dirty) { dirty = false; schedule(); }
    }
  }
  function schedule() {
    if (!timer) timer = setTimeout(fit, 32);
  }
  const observer = new ResizeObserver(schedule);
  for (const element of [header, document.getElementById('text-content'), document.getElementById('code-content'),
    document.getElementById('full-markdown'), document.querySelector('.loading-compact')]) observer.observe(element);
  const mutations = new MutationObserver(schedule);
  for (const element of [response, loading, header]) mutations.observe(element, {
    childList: true, subtree: true, characterData: true, attributes: true,
    attributeFilter: ['class', 'open', 'hidden'],
  });
  document.addEventListener('toggle', schedule, true);
  window.addEventListener('resize', schedule);
  document.fonts?.ready.then(schedule);
  api.onAnswerWindowShown?.(() => { lastSignature = ''; schedule(); });
  window.AnswerSizing = Object.freeze({ schedule, measure });
  schedule();
})();
