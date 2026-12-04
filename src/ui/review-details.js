(function installReviewDetails(root) {
  'use strict';

  function fold(container) {
    const headings = [...container.querySelectorAll('h1,h2,h3,h4,h5,h6')];
    const heading = headings
      .find(node => root.CodeExplanationLinks.normalizeHeading(node.textContent) === 'technical details');
    if (!heading || heading.closest('details')) return;
    const level = Number(heading.tagName.slice(1));
    const checks = headings.slice(0, headings.indexOf(heading)).reverse().find(node =>
      Number(node.tagName.slice(1)) === level && root.CodeExplanationLinks.normalizeHeading(node.textContent) === 'checks');
    const start = checks || heading;
    const details = document.createElement('details');
    details.className = 'review-technical-details';
    const summary = document.createElement('summary');
    summary.textContent = checks ? 'Technical details & tests' : 'Technical details';
    const body = document.createElement('div');
    body.className = 'review-technical-body';
    details.append(summary, body);
    start.before(details);
    let node = start;
    let passedTechnicalHeading = false;
    while (node) {
      if (node !== heading && passedTechnicalHeading &&
          /^H[1-6]$/.test(node.tagName) && Number(node.tagName.slice(1)) <= level) break;
      const next = node.nextElementSibling;
      if (node === heading) {
        passedTechnicalHeading = true;
        if (checks) {
          const label = document.createElement('h3');
          label.textContent = 'Why these changes work';
          body.appendChild(label);
        }
        node.remove();
      } else {
        body.appendChild(node);
      }
      node = next;
    }
  }

  root.ReviewDetails = Object.freeze({ fold });
})(window);
