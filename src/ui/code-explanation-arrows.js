(function installCodeExplanationArrows(root) {
  'use strict';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const COLORS = ['#7dd3fc', '#fbbf24', '#c4b5fd', '#6ee7b7', '#fda4af', '#fdba74'];

  function approachSteps(container, stepHeading = 'approach') {
    const heading = [...container.querySelectorAll('h1,h2,h3,h4')]
      .find(node => root.CodeExplanationLinks.normalizeHeading(node.textContent) === stepHeading);
    if (!heading) return [];
    const steps = [];
    for (let node = heading.nextElementSibling; node && !/^H[1-6]$/.test(node.tagName); node = node.nextElementSibling) {
      if (node.matches('ul,ol')) steps.push(...[...node.children].filter(child => child.tagName === 'LI'));
    }
    return steps;
  }

  // Preserve both the source text and Prism's nested tokens across line breaks.
  function wrapLines(code) {
    const lines = [];
    const newLine = () => {
      const line = document.createElement('span');
      line.className = 'code-source-line';
      line.dataset.codeLine = String(lines.length + 1);
      lines.push(line);
    };
    newLine();
    function visit(node, ancestors = []) {
      if (node.nodeType === Node.TEXT_NODE) {
        node.textContent.split('\n').forEach((part, index) => {
          if (index) newLine();
          if (!part) return;
          let parent = lines[lines.length - 1];
          for (const ancestor of ancestors) {
            const clone = ancestor.cloneNode(false);
            parent.appendChild(clone);
            parent = clone;
          }
          parent.appendChild(document.createTextNode(part));
        });
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        for (const child of node.childNodes) visit(child, [...ancestors, node]);
      }
    }
    for (const node of [...code.childNodes]) visit(node);
    code.replaceChildren();
    lines.forEach((line, index) => {
      if (index) code.appendChild(document.createTextNode('\n'));
      code.appendChild(line);
    });
    code.classList.add('linked-code');
    return lines;
  }

  class CodeExplanationArrows {
    constructor(layout, text, blocks, metadata, { stepHeading = 'approach' } = {}) {
      this.layout = layout;
      this.text = text;
      this.textScroll = layout.querySelector('.text-panel .panel-content');
      this.codeScroll = layout.querySelector('.code-panel .panel-content');
      this.steps = approachSteps(text, stepHeading);
      this.links = root.CodeExplanationLinks.resolveLinks(blocks, metadata, this.steps.length);
      this.entries = [];
      this.listeners = [];
      this.selected = null;
      this.hovered = null;
      if (!this.links.length) return;
      layout.classList.add('has-code-links');
      this.svg = document.createElementNS(SVG_NS, 'svg');
      this.svg.classList.add('code-explanation-arrows');
      this.svg.setAttribute('aria-hidden', 'true');
      const defs = document.createElementNS(SVG_NS, 'defs');
      this.svg.appendChild(defs);
      layout.appendChild(this.svg);
      const codeNodes = [...layout.querySelectorAll('.code-panel .code-content code')];
      const lines = new Map();
      for (const link of this.links) {
        if (!lines.has(link.block)) lines.set(link.block, wrapLines(codeNodes[link.block - 1]));
        const targetLines = lines.get(link.block).slice(link.start - 1, link.end);
        const step = this.steps[link.step - 1];
        const color = COLORS[(link.step - 1) % COLORS.length];
        step.classList.add('code-explanation-step');
        step.style.setProperty('--step-color', color);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'code-step-link';
        button.textContent = `${link.step}`;
        button.setAttribute('aria-label', `Show code for explanation step ${link.step}, lines ${link.start} to ${link.end}`);
        step.appendChild(button);
        targetLines.forEach(line => {
          line.classList.add('explained-code-line');
          line.style.setProperty('--step-color', color);
        });
        targetLines[0].dataset.step = String(link.step);
        const marker = document.createElementNS(SVG_NS, 'marker');
        marker.id = `code-arrow-head-${link.step}`;
        for (const [key, value] of Object.entries({ viewBox: '0 0 10 10', refX: '9', refY: '5',
          markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse' })) marker.setAttribute(key, value);
        const head = document.createElementNS(SVG_NS, 'path');
        head.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
        head.setAttribute('fill', color);
        marker.appendChild(head);
        defs.appendChild(marker);
        const path = document.createElementNS(SVG_NS, 'path');
        path.classList.add('code-explanation-arrow');
        path.dataset.step = String(link.step);
        path.setAttribute('stroke', color);
        path.setAttribute('marker-end', `url(#${marker.id})`);
        this.svg.appendChild(path);
        const entry = { ...link, stepNode: step, button, targetLines, path };
        this.entries.push(entry);
        this.listen(step, 'mouseenter', () => { this.hovered = link.step; this.highlight(); });
        this.listen(step, 'mouseleave', () => { this.hovered = null; this.highlight(); });
        this.listen(step, 'click', () => this.select(entry));
      }
      this.listen(this.textScroll, 'scroll', () => this.schedule(), { passive: true });
      this.listen(this.codeScroll, 'scroll', () => this.schedule(), { passive: true });
      this.listen(root, 'resize', () => this.schedule());
      this.observer = new ResizeObserver(() => this.schedule());
      [layout, text, ...codeNodes].forEach(node => this.observer.observe(node));
      document.fonts?.ready.then(() => this.schedule());
      this.schedule();
    }

    listen(target, type, listener, options) {
      target.addEventListener(type, listener, options);
      this.listeners.push(() => target.removeEventListener(type, listener, options));
    }

    select(entry) {
      this.selected = entry.step;
      const viewport = this.codeScroll.getBoundingClientRect();
      const first = entry.targetLines[0].getBoundingClientRect();
      const last = entry.targetLines[entry.targetLines.length - 1].getBoundingClientRect();
      if (first.top < viewport.top + 16 || last.bottom > viewport.bottom - 16) {
        this.codeScroll.scrollTo({ top: this.codeScroll.scrollTop + first.top - viewport.top - 40, behavior: 'smooth' });
      }
      this.highlight();
      this.schedule();
    }

    highlight() {
      const active = this.hovered ?? this.selected;
      for (const entry of this.entries) {
        const selected = active === entry.step;
        entry.stepNode.classList.toggle('is-linked-active', selected);
        entry.button.setAttribute('aria-pressed', String(this.selected === entry.step));
        entry.path.classList.toggle('is-linked-active', selected);
        entry.path.classList.toggle('is-linked-muted', active !== null && !selected);
        entry.targetLines.forEach(line => line.classList.toggle('is-linked-active', selected));
      }
    }

    schedule() {
      if (this.destroyed || !this.svg || this.frame) return;
      this.frame = requestAnimationFrame(() => { this.frame = null; this.draw(); });
    }

    draw() {
      const bounds = this.layout.getBoundingClientRect();
      const textView = this.textScroll.getBoundingClientRect();
      const codeView = this.codeScroll.getBoundingClientRect();
      this.svg.setAttribute('viewBox', `0 0 ${bounds.width} ${bounds.height}`);
      for (const entry of this.entries) {
        const from = entry.button.getBoundingClientRect();
        const target = entry.targetLines[0].getBoundingClientRect();
        const targetY = target.top + Math.min(target.height, parseFloat(getComputedStyle(entry.targetLines[0]).lineHeight)) / 2;
        const sourceY = from.top + from.height / 2;
        const visible = sourceY > textView.top + 4 && sourceY < textView.bottom - 4 &&
          targetY > codeView.top + 4 && targetY < codeView.bottom - 4;
        entry.path.style.display = visible ? '' : 'none';
        if (!visible) continue;
        const sx = from.right - bounds.left + 3;
        const sy = sourceY - bounds.top;
        const ex = target.left - bounds.left - 5;
        const ey = targetY - bounds.top;
        const bend = Math.max(12, (ex - sx) * 0.5);
        entry.path.setAttribute('d', `M ${sx} ${sy} C ${sx + bend} ${sy}, ${ex - bend} ${ey}, ${ex} ${ey}`);
      }
    }

    destroy() {
      this.destroyed = true;
      if (this.frame) cancelAnimationFrame(this.frame);
      this.observer?.disconnect();
      this.listeners.forEach(remove => remove());
      this.svg?.remove();
      this.layout.classList.remove('has-code-links');
    }
  }

  root.CodeExplanationArrows = CodeExplanationArrows;
})(window);
