/* Thanos Snap Cam - bridge content script (ISOLATED world)
   Relays: chrome.storage <-> page (MAIN world), chrome.runtime <-> page. */

'use strict';

(() => {
  if (window.__thanosBridgeLoaded) return;
  try { Object.defineProperty(window, '__thanosBridgeLoaded', { value: true }); } catch (e) { return; }

  const KEYS = [
    'enabled', 'sitePrefs', 'snapDetect', 'sensitivity', 'bgMode', 'bgPreset',
    'bgSolid', 'bgCustom', 'effectMode', 'dissolveMs', 'particles',
    'autoRestoreMin', 'fps'
  ];

  function sendCfg() {
    let store;
    try { store = chrome.storage.local; } catch (e) { return; }
    store.get(KEYS, (s) => {
      const detail = Object.assign({}, s);
      try { detail.frameUrl = chrome.runtime.getURL('frame/frame.html'); } catch (e) {}
      try {
        window.dispatchEvent(new CustomEvent('thanos-cfg', { detail }));
      } catch (e) {}
    });
  }

  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area === 'local') sendCfg();
    });
  } catch (e) {}

  window.addEventListener('thanos-main-ready', () => sendCfg());

  window.addEventListener('thanos-status', (e) => {
    try {
      const r = chrome.runtime.sendMessage({ t: 'thanos-status', status: e.detail });
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch (e) {}
  });

  chrome.runtime.onMessage.addListener((m, sr, resp) => {
    if (m && m.t === 'thanos-cmd') {
      try { window.dispatchEvent(new CustomEvent('thanos-cmd', { detail: String(m.action) })); } catch (e) {}
      if (resp) resp({ ok: true });
    } else if (m && m.t === 'thanos-ping') {
      if (resp) resp({ ok: true, bridge: true });
    }
    return false;
  });

  sendCfg();
})();
