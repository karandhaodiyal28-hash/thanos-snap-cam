'use strict';

(() => {
  const form = document.getElementById('fbForm');
  const thanks = document.getElementById('thanks');
  const btnCopy = document.getElementById('btnCopy');

  function buildPayload() {
    const r = form.querySelector('input[name="reason"]:checked');
    const reason = r ? r.value : 'General feedback';
    const platform = document.getElementById('platform').value;
    const details = document.getElementById('details').value.trim();
    const title = '[Feedback] ' + reason + ' (' + platform + ')';
    const body = [
      '**Reason:** ' + reason,
      '**Platform:** ' + platform,
      '**Version:** v1.5.0',
      '',
      '**Details:**',
      details || '(No extra comment provided)'
    ].join('\n');
    return { title, body };
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const { title, body } = buildPayload();
    const url = 'https://github.com/karandhaodiyal28-hash/thanos-snap-cam/issues/new' +
      '?title=' + encodeURIComponent(title) +
      '&body=' + encodeURIComponent(body);
    window.open(url, '_blank', 'noopener,noreferrer');
    form.style.display = 'none';
    thanks.classList.add('show');
  });

  btnCopy.addEventListener('click', () => {
    const { title, body } = buildPayload();
    const text = title + '\n\n' + body;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => {
        btnCopy.textContent = 'Copied!';
        setTimeout(() => { btnCopy.textContent = 'Copy Feedback'; }, 2000);
      }).catch(() => {});
    }
  });
})();
