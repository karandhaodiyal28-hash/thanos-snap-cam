/* Thanos Snap Cam - bridge content script (ISOLATED world)
   Relays: chrome.storage <-> page (MAIN world), chrome.runtime <-> page. */

'use strict';

(() => {
  if (window.__thanosBridgeLoaded) return;
  try { Object.defineProperty(window, '__thanosBridgeLoaded', { value: true }); } catch (e) { return; }

  const KEYS = [
    'enabled', 'sitePrefs', 'feedMode', 'mirrorTarget',
    'mirrorFlipH', 'mirrorFlipV', 'mirrorRotate',
    'freezeOn', 'loopDurationSec', 'loopQuality', 'loopPingPong',
    'slowVideoOn', 'audioGlitchOn', 'micSilent',
    'voiceEffect', 'ambientSound', 'ambientVol',
    'slowDelayMs', 'slowLevel',
    'facePrivacy', 'faceEmoji', 'brbMode', 'brbText',
    'camZoom', 'camBrightness', 'camContrast', 'camFilter', 'floatingBar',
    'snapDetect', 'sensitivity', 'bgMode', 'bgPreset',
    'bgSolid', 'bgCustom', 'customVideoVersion',
    'effectMode', 'dissolveMs', 'particles',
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

  window.addEventListener('thanos-picked-target', (e) => {
    try {
      const d = e && e.detail;
      if (!d || (!d.targetId && !d.feedMode)) return;
      const up = { feedMode: d.feedMode || 'mirror' };
      if (d.targetId) up.mirrorTarget = d.targetId;
      chrome.storage.local.set(up);
    } catch (err) {}
  });

  window.addEventListener('thanos-patch-cfg', (e) => {
    try {
      const d = e && e.detail;
      if (d && typeof d === 'object') chrome.storage.local.set(d);
    } catch (err) {}
  });

  chrome.runtime.onMessage.addListener((m, sr, resp) => {
    if (m && m.t === 'thanos-cmd') {
      try { window.dispatchEvent(new CustomEvent('thanos-cmd', { detail: String(m.action) })); } catch (e) {}
      if (resp) resp({ ok: true });
      return false;
    } else if (m && m.t === 'thanos-ping') {
      if (resp) resp({ ok: true, bridge: true });
      return false;
    } else if (m && m.t === 'thanos-get-loop-status') {
      let status = { recording: false, frames: 0, elapsedMs: 0, targetMs: 0 };
      const reqId = Math.random().toString(36).slice(2);
      const onReply = (e) => {
        const d = e.detail;
        if (!d || d.reqId !== reqId) return;
        status = d.status || status;
      };
      window.addEventListener('thanos-loop-reply', onReply);
      try { window.dispatchEvent(new CustomEvent('thanos-query-loop', { detail: { reqId } })); } catch (e) {}
      window.removeEventListener('thanos-loop-reply', onReply);
      if (resp) {
        if (status.armed || status.frames > 0) { resp({ ok: true, status }); return false; }
        if (window === window.top) {
          setTimeout(() => { try { resp({ ok: true, status }); } catch (e) {} }, 45);
          return true;
        }
      }
      return false;
    } else if (m && m.t === 'thanos-get-videos') {
      let videos = [];
      let armed = false;
      const reqId = Math.random().toString(36).slice(2);
      const onReply = (e) => {
        const d = e.detail;
        if (!d || d.reqId !== reqId) return;
        videos = Array.isArray(d.videos) ? d.videos : [];
        armed = !!d.armed;
      };
      window.addEventListener('thanos-videos-reply', onReply);
      try { window.dispatchEvent(new CustomEvent('thanos-query-videos', { detail: { reqId } })); } catch (e) {}
      window.removeEventListener('thanos-videos-reply', onReply);
      if (resp) {
        if (videos.length > 0 || armed) {
          resp({ ok: true, videos, armed });
          return false;
        }
        if (window === window.top) {
          setTimeout(() => { try { resp({ ok: true, videos, armed }); } catch (e) {} }, 45);
          return true;
        }
      }
      return false;
    }
    return false;
  });

  sendCfg();
})();
