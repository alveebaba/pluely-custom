(function installInterviewSafeHtml(global) {
  'use strict';

  const allowedTags = new Set([
    'P', 'BR', 'STRONG', 'EM', 'DEL', 'CODE', 'PRE', 'BLOCKQUOTE',
    'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR',
    'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'SPAN', 'DIV'
  ]);

  function safeClass(value) {
    return String(value || '')
      .split(/\s+/)
      .filter(token => /^(?:language-)?[a-z0-9_+-]{1,40}$/i.test(token))
      .join(' ');
  }

  function sanitize(html) {
    const template = document.createElement('template');
    template.innerHTML = String(html || '');
    const elements = Array.from(template.content.querySelectorAll('*'));
    elements.forEach(element => {
      if (!allowedTags.has(element.tagName)) {
        element.replaceWith(document.createTextNode(element.textContent || ''));
        return;
      }
      Array.from(element.attributes).forEach(attribute => {
        if (attribute.name === 'class') {
          const cleaned = safeClass(attribute.value);
          if (cleaned) element.setAttribute('class', cleaned);
          else element.removeAttribute('class');
        } else {
          element.removeAttribute(attribute.name);
        }
      });
    });
    return template.innerHTML;
  }

  function language(value) {
    const cleaned = String(value || '').toLowerCase().replace(/[^a-z0-9_+-]/g, '').slice(0, 30);
    const allowed = new Set([
      'text', 'plaintext', 'cpp', 'c', 'python', 'java', 'javascript', 'js',
      'typescript', 'ts', 'go', 'rust', 'sql', 'bash', 'shell', 'json',
      'html', 'css', 'csharp', 'cs', 'kotlin', 'swift'
    ]);
    return allowed.has(cleaned) ? cleaned : 'text';
  }

  global.InterviewSafeHtml = Object.freeze({ sanitize, language });
})(window);
