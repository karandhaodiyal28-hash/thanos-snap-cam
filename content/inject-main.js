/* Thanos Snap Cam - MAIN world engine (v1.1)
   Runs in the page world before site scripts. Overrides getUserMedia so every
   camera stream flows through the effects pipeline:
       camera -> [person segmentation via engine iframe] -> canvas compositing
   Effects: Thanos dust dissolve / fast fade, virtual background, real-room
   auto-fill ("empty room" reconstruction) when you vanish.

   v1.1 performance model:
   - "None" mode while visible = true passthrough (video drawn straight to the
     output canvas; no per-frame compositing at all).
   - Segmentation feed is downscaled (320px) and throttled to ~15 fps.
   - The empty room is a persistent 480px background MODEL: real room pixels
     are latched over time wherever the person is not, so when you vanish the
     actual room behind you shows up (onion-peel), not a blur.
   - No full-resolution canvas blur filters per frame (blur base is cached).
   - Particle colors are sampled from one ImageData per frame.
   100% on-device: no frame ever leaves the browser. */

'use strict';

(() => {
  if (window.__THANOS_CAM__) return;
  try { Object.defineProperty(window, '__THANOS_CAM__', { value: true }); } catch (e) { return; }

  /* ------------------------------------------------------------------ */
  /* State                                                               */
  /* ------------------------------------------------------------------ */

  const DEFAULT_CFG = {
    enabled: true,
    sitePrefs: {},
    feedMode: 'camera',
    mirrorTarget: 'auto',
    mirrorFlipH: false,
    mirrorFlipV: false,
    mirrorRotate: 0,
    freezeOn: false,
    loopDurationSec: 5,
    loopQuality: '480p',
    loopPingPong: true,
    slowVideoOn: false,
    audioGlitchOn: false,
    micSilent: false,
    voiceEffect: 'none',
    ambientSound: 'none',
    ambientVol: 35,
    slowDelayMs: 900,
    slowLevel: 'medium',
    facePrivacy: 'none',
    faceEmoji: '😎',
    brbMode: 'none',
    brbText: 'Reconnecting...',
    camZoom: 1.0,
    camBrightness: 100,
    camContrast: 100,
    camFilter: 'none',
    floatingBar: true,
    snapDetect: true,
    sensitivity: 'medium',
    bgMode: 'none',
    bgPreset: 'space',
    bgSolid: '#2a1a4a',
    bgCustom: '',
    customVideoVersion: 0,
    effectMode: 'dust',
    dissolveMs: 2400,
    particles: 'high',
    autoRestoreMin: 0,
    fps: 30
  };

  const cfg = Object.assign({}, DEFAULT_CFG);
  let cfgReceived = false;
  let frameUrl = null;

  const pipes = new Set();
  const audioPipes = new Set();

  // Global persona state (one person, possibly many camera pipelines).
  const persona = { mode: 'visible', since: 0, runId: 0, cells: null, autoTimer: 0 };
  const particles = [];

  // Global shared mask (engine iframe -> here).
  let gMask = null;       // ImageBitmap (mask canvas 256x144)
  let gMaskTs = 0;

  let iframe = null;
  let iframeReady = false;
  let lastReport = '';
  let lastDrawTs = 0;
  let rafStarted = false;
  let bgImg = null;       // Image for preset/custom background
  let bgImgKey = '';

  // Self-stream tracking (so Mirror mode never captures our own preview video).
  const selfStreams = new WeakSet();
  const selfTrackIds = new Set();
  const selfVideos = new WeakSet();
  const selfCanvases = new WeakSet();
  const trackedMediaEls = new Set();
  const peerConnections = new Set();
  const rtcRemoteVideos = new Map(); // track.id -> { track, stream, video, createdAt }
  const vidIds = new WeakMap();
  let vidSeq = 0;
  let cachedMirrorEl = null;
  let lastMirrorScan = 0;

  // Display / Region capture state (Pick Tab / Window / Screen / Tile Crop).
  let displayStream = null;
  let displayVideo = null;
  let displayPickerEl = null;
  let cropTileEl = null;
  let tilePickerCleanup = null;

  // Thumbnail snapshot helper canvas (for popup visual participant grid).
  let thumbCanvas = null;
  let thumbCtx = null;

  // Taint-safety check canvas (1x1) so cross-origin media never taints out.captureStream.
  let taintCanvas = null;
  let taintCtx = null;
  const cleanSrcCache = new Set();
  const taintedSrcCache = new Set();
  const taintedEls = new WeakSet();

  // Custom video playback state (loaded via extension iframe).
  let loadedVideoVer = 0;
  let requestedVideoVer = 0;
  let customVidEl = null;
  let customVidUrl = null;
  let customVidReady = false;
  let customVidFallback = false;
  let customVidBmp = null;

  // Live attentive loop recorder state.
  const loopRec = {
    active: false,
    frames: [],
    startedAt: 0,
    targetMs: 5000,
    lastCap: 0,
    capturing: false,
    playIdx: 0,
    dir: 1,
    lastStep: 0,
    capCanvas: null,
    capCtx: null
  };

  // Smoothed face region (estimated from MediaPipe segmentation mask).
  const faceBox = { valid: false, ts: 0, lastScan: 0, cx: 0.5, cy: 0.34, rx: 0.14, ry: 0.18, scanC: null, scanCtx: null };

  // Floating quick-action pill UI on call pages.
  let floatBar = null;
  let floatBarCollapsed = false;

  /* ------------------------------------------------------------------ */
  /* Small utils                                                         */
  /* ------------------------------------------------------------------ */

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const rand = Math.random;

  function report(status) {
    if (status === lastReport) return;
    lastReport = status;
    try { window.dispatchEvent(new CustomEvent('thanos-status', { detail: status })); } catch (e) {}
  }

  function effEnabled() {
    try {
      const sp = cfg.sitePrefs && cfg.sitePrefs[location.origin];
      return !!cfg.enabled && !(sp && sp.enabled === false);
    } catch (e) { return !!cfg.enabled; }
  }

  /* ------------------------------------------------------------------ */
  /* Config (from bridge / test page)                                    */
  /* ------------------------------------------------------------------ */

  window.addEventListener('thanos-cfg', (e) => {
    const d = e.detail || {};
    cfgReceived = true;
    Object.assign(cfg, d);
    if (d.audioMode === 'silent' && d.micSilent === undefined) cfg.micSilent = true;
    if (d.audioMode === 'glitch' && d.audioGlitchOn === undefined) cfg.audioGlitchOn = true;
    if (d.frameUrl) frameUrl = d.frameUrl;
    if (!bgImgKey || bgImgKey !== bgKey()) loadBgImage();
    syncCfgToFrame();
    syncCustomVideoState();
    syncSnapDetect();
    syncAudioPipes();
    syncFloatingBar();
    if (cfg.feedMode !== 'display') hideDisplayPicker();
    else if (effEnabled() && pipes.size > 0 && !getDisplayVideoSource()) showDisplayPicker();
  });

  function patchCfg(partial) {
    Object.assign(cfg, partial);
    try { window.dispatchEvent(new CustomEvent('thanos-patch-cfg', { detail: partial })); } catch (e) {}
    syncAudioPipes();
    syncFloatingBar();
  }

  function bgKey() {
    return cfg.bgMode === 'preset' ? ('preset:' + cfg.bgPreset)
      : cfg.bgMode === 'custom' ? ('custom:' + (cfg.bgCustom || '').slice(-48))
      : '';
  }

  function loadBgImage() {
    bgImg = null;
    bgImgKey = bgKey();
    let src = null;
    if (cfg.bgMode === 'preset') {
      try { src = new URL('assets/bg-' + cfg.bgPreset + '.jpg', location.href).href; } catch (e) {}
      if (frameUrl) {
        // resolve relative to extension root via frame URL
        try { src = new URL('assets/bg-' + cfg.bgPreset + '.jpg', frameUrl.replace('frame/frame.html', '')).href; } catch (e) {}
      }
    } else if (cfg.bgMode === 'custom' && cfg.bgCustom) {
      src = cfg.bgCustom;
    }
    if (!src) return;
    const im = new Image();
    im.onload = () => { bgImg = im; };
    im.src = src;
  }

  // Handshake with the isolated-world bridge. Retries until config arrives.
  let readyTries = 0;
  function announceReady() {
    try { window.dispatchEvent(new CustomEvent('thanos-main-ready', { detail: { v: 1 } })); } catch (e) {}
  }
  announceReady();
  const readyIv = setInterval(() => {
    readyTries++;
    if (cfgReceived || readyTries > 50) { clearInterval(readyIv); return; }
    announceReady();
  }, 400);

  // Extension-page fallback (test page): derive frame URL from location.
  function ensureFrameUrl() {
    if (frameUrl) return frameUrl;
    try {
      if (location.protocol === 'chrome-extension:') {
        frameUrl = new URL('frame/frame.html', location.href).href;
        return frameUrl;
      }
    } catch (e) {}
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* Engine iframe (extension origin; runs MediaPipe segmentation)        */
  /* ------------------------------------------------------------------ */

  function ensureIframe() {
    if (iframe) return iframe;
    const url = ensureFrameUrl();
    if (!url) return null;
    try {
      iframe = document.createElement('iframe');
      iframe.src = url;
      iframe.setAttribute('aria-hidden', 'true');
      iframe.setAttribute('title', 'thanos-cam-engine');
      iframe.style.cssText = 'position:fixed;left:0;top:0;width:3px;height:3px;' +
        'opacity:0.01;border:0;margin:0;padding:0;pointer-events:none;z-index:-2147483647;overflow:hidden;';
      const host = document.documentElement || document.body;
      if (host) host.appendChild(iframe);
      else return (iframe = null);
    } catch (e) { return (iframe = null); }

    window.addEventListener('message', (e) => {
      if (!iframe || e.source !== iframe.contentWindow) return;
      const d = e.data;
      if (!d || typeof d !== 'object' || d.ch !== 'thanos') return;
      if (d.t === 'hello') {
        sendToFrame({ t: 'init', cfg: {} });
      } else if (d.t === 'ready') {
        iframeReady = true;
        syncCfgToFrame();
        syncCustomVideoState();
      } else if (d.t === 'mask') {
        if (gMask) { try { gMask.close(); } catch (e2) {} }
        gMask = d.bmp;
        gMaskTs = performance.now();
      } else if (d.t === 'custom-video-buf') {
        onCustomVideoBuf(d.buf, d.mime, d.version);
      } else if (d.t === 'custom-video-empty') {
        clearCustomVideo();
        loadedVideoVer = d.version || 0;
        requestedVideoVer = 0;
      } else if (d.t === 'custom-video-frame') {
        if (customVidBmp) { try { customVidBmp.close(); } catch (e2) {} }
        customVidBmp = d.bmp;
      } else if (d.t === 'custom-video-err') {
        requestedVideoVer = 0;
      }
    });
    return iframe;
  }

  function sendToFrame(msg, transfer) {
    if (iframe && iframe.contentWindow) {
      msg.ch = 'thanos';
      try { iframe.contentWindow.postMessage(msg, '*', transfer || []); } catch (e) {}
    }
  }

  function syncCfgToFrame() {
    if (!iframeReady) return;
    sendToFrame({ t: 'init', cfg: { segOn: effEnabled() } });
  }

  /* ------------------------------------------------------------------ */
  /* Custom video loader & player                                        */
  /* ------------------------------------------------------------------ */

  function needsCustomVideo() {
    return effEnabled() && pipes.size > 0 &&
      (cfg.feedMode === 'custom-video' || (cfg.feedMode === 'camera' && cfg.bgMode === 'custom-video'));
  }

  function clearCustomVideo() {
    if (customVidFallback) {
      customVidFallback = false;
      sendToFrame({ t: 'custom-video-fallback', on: false });
    }
    if (customVidBmp) { try { customVidBmp.close(); } catch (e) {} customVidBmp = null; }
    if (customVidEl) {
      try { customVidEl.pause(); customVidEl.removeAttribute('src'); customVidEl.load(); } catch (e) {}
      customVidEl = null;
    }
    if (customVidUrl) { try { URL.revokeObjectURL(customVidUrl); } catch (e) {} customVidUrl = null; }
    customVidReady = false;
  }

  function syncCustomVideoState() {
    const ver = cfg.customVideoVersion || 0;
    if (!ver) {
      if (loadedVideoVer || customVidEl || customVidFallback) clearCustomVideo();
      loadedVideoVer = 0;
      requestedVideoVer = 0;
      return;
    }
    if (!needsCustomVideo()) {
      if (customVidEl && !customVidEl.paused) { try { customVidEl.pause(); } catch (e) {} }
      if (customVidFallback) {
        customVidFallback = false;
        sendToFrame({ t: 'custom-video-fallback', on: false });
      }
      return;
    }
    ensureIframe();
    if (ver !== loadedVideoVer && ver !== requestedVideoVer && iframeReady) {
      requestedVideoVer = ver;
      sendToFrame({ t: 'get-custom-video', version: ver });
      return;
    }
    if (customVidEl && customVidEl.paused && !customVidFallback) {
      try { customVidEl.play().catch(() => {}); } catch (e) {}
    }
  }

  function onCustomVideoBuf(buf, mime, version) {
    clearCustomVideo();
    loadedVideoVer = version || (cfg.customVideoVersion || 1);
    requestedVideoVer = 0;
    if (!buf) return;
    try {
      const blob = new Blob([buf], { type: mime || 'video/mp4' });
      const url = URL.createObjectURL(blob);
      const v = document.createElement('video');
      v.muted = true;
      v.loop = true;
      v.playsInline = true;
      v.autoplay = true;
      selfVideos.add(v);

      let settled = false;
      const triggerFallback = () => {
        if (settled) return;
        settled = true;
        customVidReady = false;
        if (customVidEl === v) {
          try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {}
          customVidEl = null;
        }
        if (customVidUrl === url) { try { URL.revokeObjectURL(url); } catch (e) {} customVidUrl = null; }
        customVidFallback = true;
        sendToFrame({ t: 'custom-video-fallback', on: true });
      };

      const to = setTimeout(() => {
        if (!customVidReady) triggerFallback();
      }, 2000);

      v.addEventListener('error', () => { clearTimeout(to); triggerFallback(); }, { once: true });
      v.addEventListener('canplay', () => {
        if (settled) return;
        settled = true;
        clearTimeout(to);
        customVidReady = true;
        try { v.play().catch(() => {}); } catch (e) {}
      }, { once: true });

      customVidUrl = url;
      customVidEl = v;
      v.src = url;
      try { v.play().catch(() => {}); } catch (e) {}
    } catch (e) {
      customVidFallback = true;
      sendToFrame({ t: 'custom-video-fallback', on: true });
    }
  }

  function getCustomVideoSource() {
    if (customVidFallback) return customVidBmp || null;
    if (customVidEl && customVidEl.readyState >= 2 && customVidEl.videoWidth > 0) {
      if (customVidEl.paused) { try { customVidEl.play().catch(() => {}); } catch (e) {} }
      return customVidEl;
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* Early hooks: HTMLMediaElement.srcObject + RTCPeerConnection         */
  /* ------------------------------------------------------------------ */

  try {
    const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
    if (desc && desc.set && desc.get && !HTMLMediaElement.prototype.__thanosSrcObj) {
      Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
        configurable: true,
        enumerable: desc.enumerable,
        get: function () { return desc.get.call(this); },
        set: function (val) {
          if (this && this.tagName === 'VIDEO' && !selfVideos.has(this)) {
            if (val) trackedMediaEls.add(this);
            else trackedMediaEls.delete(this);
          }
          return desc.set.call(this, val);
        }
      });
      Object.defineProperty(HTMLMediaElement.prototype, '__thanosSrcObj', { value: true });
    }
  } catch (e) {}

  function registerRemoteTrack(track) {
    if (!track || track.kind !== 'video') return;
    if (selfTrackIds.has(track.id)) return;
    if (rtcRemoteVideos.has(track.id)) return;
    try {
      const ms = new MediaStream([track]);
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      selfVideos.add(v);
      v.srcObject = ms;
      try { v.play().catch(() => {}); } catch (e) {}

      const entry = { track, stream: ms, video: v, createdAt: performance.now() };
      rtcRemoteVideos.set(track.id, entry);

      const cleanup = () => {
        rtcRemoteVideos.delete(track.id);
        try { v.pause(); v.srcObject = null; } catch (e) {}
      };
      track.addEventListener('ended', cleanup, { once: true });
    } catch (e) {}
  }

  function syncPeerReceivers() {
    for (const pc of peerConnections) {
      try {
        if (pc.connectionState === 'closed' || pc.signalingState === 'closed') {
          peerConnections.delete(pc);
          continue;
        }
        if (typeof pc.getReceivers === 'function') {
          const recs = pc.getReceivers();
          for (let i = 0; i < recs.length; i++) {
            const tr = recs[i] && recs[i].track;
            if (tr && tr.kind === 'video' && tr.readyState === 'live') registerRemoteTrack(tr);
          }
        }
      } catch (e) {}
    }
  }

  try {
    const OrigRTC = window.RTCPeerConnection || window.webkitRTCPeerConnection;
    if (OrigRTC && !OrigRTC.__thanosPatched) {
      const PatchedRTC = function (...args) {
        const pc = new OrigRTC(...args);
        try {
          peerConnections.add(pc);
          pc.addEventListener('track', (ev) => {
            if (ev && ev.track) registerRemoteTrack(ev.track);
          });
          pc.addEventListener('connectionstatechange', () => {
            if (pc.connectionState === 'closed') peerConnections.delete(pc);
          });
        } catch (e) {}
        return pc;
      };
      PatchedRTC.prototype = OrigRTC.prototype;
      Object.setPrototypeOf(PatchedRTC, OrigRTC);
      try { Object.defineProperty(PatchedRTC, '__thanosPatched', { value: true }); } catch (e) {}
      if (window.RTCPeerConnection) window.RTCPeerConnection = PatchedRTC;
      if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = PatchedRTC;
    }
  } catch (e) {}

  /* ------------------------------------------------------------------ */
  /* DOM, iframe, WebRTC & canvas scanner + host mirror picker           */
  /* ------------------------------------------------------------------ */

  function getVideoId(v) {
    let id = vidIds.get(v);
    if (!id) { id = 'v' + (++vidSeq); vidIds.set(v, id); }
    return id;
  }

  function trackSelfTrack(t) {
    if (!t || !t.id) return;
    selfTrackIds.add(t.id);
    if (typeof t.clone === 'function' && !t.__thanosCloneWrapped) {
      const origClone = t.clone.bind(t);
      t.clone = function () {
        const cloned = origClone();
        trackSelfTrack(cloned);
        return cloned;
      };
      try { Object.defineProperty(t, '__thanosCloneWrapped', { value: true }); } catch (e) {}
    }
  }

  function isSelfVideo(v) {
    if (!v) return true;
    if (selfVideos.has(v)) return true;
    if (iframe && iframe.contains(v)) return true;
    try {
      const so = v.srcObject;
      if (so) {
        if (selfStreams.has(so)) return true;
        if (typeof so.getVideoTracks === 'function') {
          const tracks = so.getVideoTracks();
          for (let i = 0; i < tracks.length; i++) {
            if (selfTrackIds.has(tracks[i].id)) return true;
            if (tracks[i].label && tracks[i].label.indexOf('ThanosCam (') === 0) return true;
          }
        }
      }
    } catch (e) {}
    return false;
  }

  function isDrawableClean(el) {
    if (!el) return false;
    if (taintedEls.has(el)) return false;
    if (el.tagName === 'VIDEO' && el.srcObject) return true;
    if (el.tagName === 'VIDEO' && el.currentSrc) {
      if (cleanSrcCache.has(el.currentSrc)) return true;
      if (taintedSrcCache.has(el.currentSrc)) return false;
    }
    try {
      if (!taintCanvas) {
        taintCanvas = document.createElement('canvas');
        taintCanvas.width = 1; taintCanvas.height = 1;
        selfCanvases.add(taintCanvas);
        taintCtx = taintCanvas.getContext('2d', { willReadFrequently: true });
      }
      taintCtx.clearRect(0, 0, 1, 1);
      taintCtx.drawImage(el, 0, 0, 1, 1);
      taintCtx.getImageData(0, 0, 1, 1);
      if (el.tagName === 'VIDEO' && el.currentSrc) cleanSrcCache.add(el.currentSrc);
      return true;
    } catch (e) {
      taintedEls.add(el);
      if (el.tagName === 'VIDEO' && el.currentSrc) taintedSrcCache.add(el.currentSrc);
      return false;
    }
  }

  function collectElements(root, vidsOut, canvasesOut, seenRoots) {
    if (!root || seenRoots.has(root)) return;
    seenRoots.add(root);
    try {
      const els = root.querySelectorAll('*');
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (el.tagName === 'VIDEO') vidsOut.push(el);
        else if (el.tagName === 'CANVAS') canvasesOut.push(el);
        else if (el.tagName === 'IFRAME' && el !== iframe) {
          try { if (el.contentDocument) collectElements(el.contentDocument, vidsOut, canvasesOut, seenRoots); } catch (e) {}
        }
        if (el.shadowRoot) collectElements(el.shadowRoot, vidsOut, canvasesOut, seenRoots);
      }
    } catch (e) {}
  }

  function isMeetSelfTile(el) {
    try {
      let cur = el;
      for (let d = 0; cur && d < 6; d++, cur = cur.parentElement) {
        if (cur.getAttribute && cur.getAttribute('data-is-self') === 'true') return true;
      }
    } catch (e) {}
    return false;
  }

  function extractTileMeta(el, idx, prefix) {
    const vw = el.videoWidth || el.width || 0;
    const vh = el.videoHeight || el.height || 0;
    const res = vw && vh ? (vw + '×' + vh) : 'no signal';
    let name = '';
    let isScreen = false;
    try {
      const directAria = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '';
      if (directAria) name = directAria;
      let cur = el;
      for (let d = 0; cur && d < 6; d++, cur = cur.parentElement) {
        if (cur.getAttribute) {
          const sn = cur.getAttribute('data-self-name') || cur.getAttribute('data-participant-name') || '';
          if (sn && !name) name = sn;
          const al = cur.getAttribute('aria-label') || '';
          if (al && /present|screen|share/i.test(al)) isScreen = true;
          if (al && !name && al.length < 48) name = al;
        }
        if (!name && cur.querySelector && d >= 1 && d <= 4) {
          const badge = cur.querySelector('[data-self-name], [data-participant-name], [jsname="YSxPC"]');
          if (badge) {
            const bt = (badge.getAttribute('data-self-name') || badge.textContent || '').trim();
            if (bt && bt.length <= 36) name = bt;
          }
        }
        if (name && isScreen) break;
      }
    } catch (e) {}
    name = (name || '').replace(/\s+/g, ' ').trim();
    if (/present|screen|share/i.test(name)) isScreen = true;
    const cleanName = name ? name.slice(0, 28) : (prefix + ' #' + (idx + 1));
    return {
      title: cleanName,
      isScreen,
      label: cleanName + ' (' + res + ')'
    };
  }

  function captureThumb(el) {
    try {
      if (!isDrawableClean(el)) return '';
      if (!thumbCanvas) {
        thumbCanvas = document.createElement('canvas');
        thumbCanvas.width = 120;
        thumbCanvas.height = 68;
        selfCanvases.add(thumbCanvas);
        thumbCtx = thumbCanvas.getContext('2d');
      }
      drawContain(thumbCtx, el, 120, 68);
      return thumbCanvas.toDataURL('image/jpeg', 0.58);
    } catch (e) {
      return '';
    }
  }

  function getTrackIdsOf(v) {
    const ids = [];
    try {
      const so = v && v.srcObject;
      if (so && typeof so.getVideoTracks === 'function') {
        const tr = so.getVideoTracks();
        for (let i = 0; i < tr.length; i++) if (tr[i].id) ids.push(tr[i].id);
      }
    } catch (e) {}
    return ids;
  }

  function scanVideos(withThumbs) {
    syncPeerReceivers();
    const domVids = [];
    const domCanvases = [];
    const seenRoots = new Set();
    let rootDoc = document;
    try { if (window.top && window.top.document) rootDoc = window.top.document; } catch (e) {}
    collectElements(rootDoc, domVids, domCanvases, seenRoots);
    if (rootDoc !== document) collectElements(document, domVids, domCanvases, seenRoots);

    const seenEls = new Set();
    const list = [];
    const visibleTrackIds = new Set();

    const pushVideo = (v, isOffDom, extraLabel, createdAt, isScreenHint) => {
      if (!v || seenEls.has(v)) return;
      seenEls.add(v);
      const isSelf = !extraLabel && (isSelfVideo(v) || isMeetSelfTile(v));
      const vw = v.videoWidth || 0;
      const vh = v.videoHeight || 0;
      const ready = v.readyState >= 2 && vw >= 32 && vh >= 32 && !v.ended && isDrawableClean(v);
      let rw = 0, rh = 0, visible = false;
      if (!isOffDom && v.isConnected) {
        try {
          const r = v.getBoundingClientRect();
          rw = Math.round(r.width);
          rh = Math.round(r.height);
          visible = rw > 8 && rh > 8 && r.bottom > 0 && r.right > 0;
        } catch (e) {}
      }
      const playing = ready && !v.paused;
      const area = visible ? (rw * rh) : (vw * vh * 0.25);
      if (!isSelf && ready && visible) {
        getTrackIdsOf(v).forEach((tid) => visibleTrackIds.add(tid));
      }
      const meta = extraLabel
        ? { title: extraLabel.split(' (')[0], isScreen: !!isScreenHint, label: extraLabel }
        : extractTileMeta(v, list.length, 'Participant');
      list.push({
        id: getVideoId(v),
        el: v,
        kind: extraLabel ? 'webrtc' : 'video',
        isSelf,
        isScreen: meta.isScreen,
        title: meta.title,
        ready,
        playing,
        visible,
        vw, vh, rw, rh,
        area,
        createdAt: createdAt || 0,
        label: meta.label,
        thumb: ''
      });
    };

    for (let i = 0; i < domVids.length; i++) {
      const v = domVids[i];
      if (selfVideos.has(v) || (iframe && iframe.contains(v))) continue;
      pushVideo(v, false, null, 0, false);
    }

    for (const v of trackedMediaEls) {
      if (selfVideos.has(v)) continue;
      if (!v.srcObject) { trackedMediaEls.delete(v); continue; }
      pushVideo(v, !v.isConnected, null, 0, false);
    }

    let rtcIdx = 0;
    for (const [tid, entry] of rtcRemoteVideos.entries()) {
      if (entry.track.readyState === 'ended') { rtcRemoteVideos.delete(tid); continue; }
      if (visibleTrackIds.has(tid)) continue; // already visible as a DOM <video>
      rtcIdx++;
      const v = entry.video;
      if (v.paused) { try { v.play().catch(() => {}); } catch (e) {} }
      const vw = v.videoWidth || 0;
      const vh = v.videoHeight || 0;
      const res = vw && vh ? (vw + '×' + vh) : 'connecting';
      const isScr = entry.track.contentHint === 'detail' || vw >= 1280;
      const hint = isScr ? 'Screen / Host' : 'Remote Stream';
      pushVideo(v, true, hint + ' #' + rtcIdx + ' (' + res + ')', entry.createdAt, isScr);
    }

    // Fallback: large active <canvas> elements (e.g., Zoom Web WASM renderer)
    let cIdx = 0;
    for (let i = 0; i < domCanvases.length; i++) {
      const c = domCanvases[i];
      if (selfCanvases.has(c) || seenEls.has(c)) continue;
      if (c.width < 160 || c.height < 120) continue;
      let rw = 0, rh = 0, visible = false;
      try {
        const r = c.getBoundingClientRect();
        rw = Math.round(r.width);
        rh = Math.round(r.height);
        visible = rw >= 120 && rh >= 80 && r.bottom > 0 && r.right > 0;
      } catch (e) {}
      if (!visible) continue;
      if (!isDrawableClean(c)) continue;
      cIdx++;
      const meta = extractTileMeta(c, cIdx - 1, 'Canvas');
      list.push({
        id: getVideoId(c),
        el: c,
        kind: 'canvas',
        isSelf: false,
        isScreen: meta.isScreen,
        title: meta.title,
        ready: true,
        playing: true,
        visible: true,
        vw: c.width, vh: c.height, rw, rh,
        area: rw * rh,
        createdAt: 0,
        label: meta.label,
        thumb: ''
      });
    }

    if (withThumbs) {
      let thumbCount = 0;
      const ordered = list.filter((x) => !x.isSelf && x.ready)
        .sort((a, b) => ((b.visible ? 1e9 : 0) + b.area) - ((a.visible ? 1e9 : 0) + a.area));
      for (let i = 0; i < ordered.length && thumbCount < 12; i++) {
        ordered[i].thumb = captureThumb(ordered[i].el);
        if (ordered[i].thumb) thumbCount++;
      }
    }

    return list;
  }

  window.addEventListener('thanos-query-videos', (e) => {
    const reqId = e && e.detail && e.detail.reqId;
    const scanned = scanVideos(true);
    const videos = scanned.map((x) => ({
      id: x.id,
      title: x.title,
      label: x.label,
      kind: x.kind,
      isScreen: !!x.isScreen,
      vw: x.vw,
      vh: x.vh,
      rw: x.rw,
      rh: x.rh,
      playing: x.playing,
      ready: x.ready,
      isSelf: x.isSelf,
      thumb: x.thumb || ''
    }));
    try {
      window.dispatchEvent(new CustomEvent('thanos-videos-reply', {
        detail: { reqId, armed: pipes.size > 0, videos }
      }));
    } catch (err) {}
  });

  function isMirrorSourceAlive(el) {
    if (!el) return false;
    if (el.tagName === 'CANVAS') return el.isConnected && el.width >= 160 && el.height >= 120;
    if (!selfVideos.has(el) && isSelfVideo(el)) return false;
    return el.readyState >= 2 && el.videoWidth >= 32 && !el.ended;
  }

  function pickMirrorVideo(now) {
    if (now - lastMirrorScan < 250 && cachedMirrorEl && isMirrorSourceAlive(cachedMirrorEl)) {
      if (!cfg.mirrorTarget || cfg.mirrorTarget === 'auto' || getVideoId(cachedMirrorEl) === cfg.mirrorTarget) {
        if (cachedMirrorEl.tagName === 'VIDEO' && cachedMirrorEl.paused) {
          try { cachedMirrorEl.play().catch(() => {}); } catch (e) {}
        }
        return cachedMirrorEl;
      }
    }
    lastMirrorScan = now;
    const list = scanVideos(false);
    const target = cfg.mirrorTarget || 'auto';
    if (target !== 'auto') {
      for (let i = 0; i < list.length; i++) {
        if (list[i].id === target && !list[i].isSelf && list[i].ready) {
          cachedMirrorEl = list[i].el;
          if (cachedMirrorEl.tagName === 'VIDEO' && cachedMirrorEl.paused) {
            try { cachedMirrorEl.play().catch(() => {}); } catch (e) {}
          }
          return cachedMirrorEl;
        }
      }
      cachedMirrorEl = null;
      return null;
    }
    let best = null;
    let bestScore = -1;
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (it.isSelf || !it.ready) continue;
      const isVid = it.kind !== 'canvas' ? 1 : 0;
      const score = (isVid * 1e11) + (it.playing ? 1e9 : 0) + (it.visible ? 1e6 : 0) + it.area + (it.createdAt * 0.001);
      if (score > bestScore) { bestScore = score; best = it.el; }
    }
    cachedMirrorEl = best;
    return best;
  }

  /* ------------------------------------------------------------------ */
  /* Display / Tab / Screen / Region-Crop capture + Interactive Picker   */
  /* ------------------------------------------------------------------ */

  function stopDisplayCapture() {
    cropTileEl = null;
    if (displayStream) {
      try { displayStream.getTracks().forEach((t) => t.stop()); } catch (e) {}
      displayStream = null;
    }
    if (displayVideo) {
      try { displayVideo.pause(); displayVideo.srcObject = null; } catch (e) {}
      displayVideo = null;
    }
  }

  function hideDisplayPicker() {
    if (displayPickerEl) {
      try { displayPickerEl.remove(); } catch (e) {}
      displayPickerEl = null;
    }
  }

  function showToastBanner(text) {
    try {
      const t = document.createElement('div');
      t.setAttribute('data-thanos-ui', '1');
      t.textContent = text;
      t.style.cssText = 'position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483647;' +
        'padding:9px 16px;border-radius:10px;background:#1f1233;color:#f5b942;border:1px solid #8b5cf6;' +
        'font:600 13px/1.3 "Segoe UI",system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.5);';
      (document.body || document.documentElement).appendChild(t);
      setTimeout(() => { try { t.remove(); } catch (e) {} }, 2600);
    } catch (e) {}
  }

  async function startDisplayCapture(targetCropEl) {
    hideDisplayPicker();
    if (!md || !md.getDisplayMedia) return false;
    try {
      const opts = { video: { frameRate: 30 }, audio: false };
      if (targetCropEl) opts.preferCurrentTab = true;
      const s = await md.getDisplayMedia(opts);
      stopDisplayCapture();
      const tr = s.getVideoTracks()[0];
      if (!tr) { s.getTracks().forEach((t) => t.stop()); return false; }

      if (targetCropEl && window.CropTarget && typeof tr.cropTo === 'function') {
        try {
          const ct = await window.CropTarget.fromElement(targetCropEl);
          await tr.cropTo(ct);
          cropTileEl = targetCropEl;
        } catch (err) {
          /* If user picked another tab/window instead of current tab, keep uncropped stream */
        }
      }

      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      selfVideos.add(v);
      v.srcObject = s;
      try { await v.play(); } catch (e) {}
      displayStream = s;
      displayVideo = v;
      tr.addEventListener('ended', () => {
        if (displayStream === s) stopDisplayCapture();
      }, { once: true });
      return true;
    } catch (e) {
      return false;
    }
  }

  function showDisplayPicker(targetCropEl) {
    hideDisplayPicker();
    try {
      const bar = document.createElement('div');
      bar.setAttribute('data-thanos-ui', '1');
      bar.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);' +
        'z-index:2147483647;display:flex;align-items:center;gap:10px;padding:10px 14px;' +
        'background:linear-gradient(135deg,#1f1233,#2e1654);color:#f1e9ff;' +
        'border:1px solid #8b5cf6;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.55);' +
        'font:600 13px/1.3 "Segoe UI",system-ui,sans-serif;';
      const txt = document.createElement('span');
      txt.textContent = targetCropEl
        ? 'Antidote: Capture & crop that exact tile (pick This Tab in Chrome)'
        : 'Thanos Snap Cam: Select Host Tab / Window / Screen';
      const btnPick = document.createElement('button');
      btnPick.textContent = targetCropEl ? 'Capture Selected Tile' : 'Choose Screen / Tab';
      btnPick.style.cssText = 'border:0;border-radius:8px;padding:6px 12px;cursor:pointer;' +
        'background:linear-gradient(135deg,#a855f7,#6d28d9);color:#fff;font-weight:700;font-size:12px;';
      btnPick.onclick = () => { startDisplayCapture(targetCropEl || null); };
      const btnClose = document.createElement('button');
      btnClose.textContent = '✕';
      btnClose.style.cssText = 'border:1px solid #5b3b96;border-radius:8px;padding:5px 9px;cursor:pointer;' +
        'background:transparent;color:#d8ccf0;font-size:12px;';
      btnClose.onclick = () => { hideDisplayPicker(); };
      bar.appendChild(txt);
      bar.appendChild(btnPick);
      bar.appendChild(btnClose);
      (document.body || document.documentElement).appendChild(bar);
      displayPickerEl = bar;
    } catch (e) {}
  }

  function findTileAtPoint(x, y) {
    let els = [];
    try { els = document.elementsFromPoint(x, y) || []; } catch (e) { return null; }
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (!el || (el.closest && el.closest('[data-thanos-ui]'))) continue;
      if ((el.tagName === 'VIDEO' || el.tagName === 'CANVAS') &&
          !selfVideos.has(el) && !selfCanvases.has(el) && !(iframe && iframe.contains(el))) {
        const vw = el.videoWidth || el.width || 0;
        const vh = el.videoHeight || el.height || 0;
        if (vw >= 32 && vh >= 32 && isDrawableClean(el)) {
          return { boxEl: el, mediaEl: el, meta: extractTileMeta(el, 0, el.tagName === 'CANVAS' ? 'Canvas' : 'Participant') };
        }
      }
    }
    // Look inside participant containers underneath pointer overlays
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (!el || (el.closest && el.closest('[data-thanos-ui]'))) continue;
      const tile = (el.closest && el.closest('[data-participant-id], [data-requested-participant-id]')) || el;
      if (!tile || tile === document.body || tile === document.documentElement) continue;
      let rect;
      try { rect = tile.getBoundingClientRect(); } catch (e) { continue; }
      if (rect.width < 100 || rect.height < 75 || rect.width > window.innerWidth * 0.96 && rect.height > window.innerHeight * 0.96) {
        if (tile !== el) continue;
      }
      if (tile.querySelectorAll) {
        const media = tile.querySelectorAll('video, canvas');
        for (let j = 0; j < media.length; j++) {
          const m = media[j];
          if (selfVideos.has(m) || selfCanvases.has(m) || (iframe && iframe.contains(m))) continue;
          const vw = m.videoWidth || m.width || 0;
          const vh = m.videoHeight || m.height || 0;
          if (vw >= 32 && vh >= 32 && isDrawableClean(m)) {
            return { boxEl: m, mediaEl: m, meta: extractTileMeta(m, 0, m.tagName === 'CANVAS' ? 'Canvas' : 'Participant') };
          }
        }
        // Embedded iframe / protected region inside tile
        const emb = tile.querySelector('iframe');
        if (emb && emb !== iframe) {
          const er = emb.getBoundingClientRect();
          if (er.width >= 100 && er.height >= 75) {
            return { boxEl: emb, mediaEl: null, meta: { title: 'Protected / Embedded Tile', isScreen: true, label: 'Embedded Region' } };
          }
        }
      }
    }
    return null;
  }

  function startTilePicker() {
    if (tilePickerCleanup) { tilePickerCleanup(); tilePickerCleanup = null; }
    try {
      const box = document.createElement('div');
      box.setAttribute('data-thanos-ui', '1');
      box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;display:none;' +
        'border:3px solid #f5b942;border-radius:10px;box-shadow:0 0 0 9999px rgba(10,4,22,.35);' +
        'transition:all .06s ease-out;';

      const tag = document.createElement('div');
      tag.setAttribute('data-thanos-ui', '1');
      tag.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;display:none;' +
        'padding:4px 10px;border-radius:8px;background:#1f1233;color:#f5b942;border:1px solid #f5b942;' +
        'font:700 12px/1.3 "Segoe UI",system-ui,sans-serif;';

      const banner = document.createElement('div');
      banner.setAttribute('data-thanos-ui', '1');
      banner.style.cssText = 'position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483647;' +
        'display:flex;align-items:center;gap:10px;padding:9px 14px;border-radius:12px;' +
        'background:linear-gradient(135deg,#1f1233,#2e1654);color:#f1e9ff;border:1px solid #f5b942;' +
        'font:600 13px/1.3 "Segoe UI",system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.55);';
      const msg = document.createElement('span');
      msg.textContent = 'Click any participant video or screen share to mirror (Esc to cancel)';
      const cancelBtn = document.createElement('button');
      cancelBtn.textContent = 'Cancel';
      cancelBtn.style.cssText = 'border:1px solid #5b3b96;border-radius:8px;padding:4px 10px;cursor:pointer;' +
        'background:transparent;color:#f1e9ff;font-size:12px;';
      banner.appendChild(msg);
      banner.appendChild(cancelBtn);

      const host = document.body || document.documentElement;
      host.appendChild(box);
      host.appendChild(tag);
      host.appendChild(banner);

      let currentHit = null;

      const onMove = (e) => {
        const hit = findTileAtPoint(e.clientX, e.clientY);
        currentHit = hit;
        if (!hit) {
          box.style.display = 'none';
          tag.style.display = 'none';
          return;
        }
        const r = hit.boxEl.getBoundingClientRect();
        box.style.display = 'block';
        box.style.left = r.left + 'px';
        box.style.top = r.top + 'px';
        box.style.width = r.width + 'px';
        box.style.height = r.height + 'px';
        tag.style.display = 'block';
        tag.style.left = Math.max(8, r.left + 8) + 'px';
        tag.style.top = Math.max(8, r.top + 8) + 'px';
        tag.textContent = (hit.mediaEl ? 'Mirror: ' : 'Region Capture: ') + hit.meta.title;
      };

      const onClick = (e) => {
        if (cancelBtn.contains(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        const hit = findTileAtPoint(e.clientX, e.clientY) || currentHit;
        cleanup();
        if (!hit) {
          showToastBanner('No video/screen found at that spot');
          return;
        }
        if (hit.mediaEl) {
          const id = getVideoId(hit.mediaEl);
          cfg.feedMode = 'mirror';
          cfg.mirrorTarget = id;
          cachedMirrorEl = hit.mediaEl;
          try {
            window.dispatchEvent(new CustomEvent('thanos-picked-target', {
              detail: { feedMode: 'mirror', targetId: id }
            }));
          } catch (err) {}
          showToastBanner('Mirroring: ' + hit.meta.title);
        } else {
          cfg.feedMode = 'display';
          try {
            window.dispatchEvent(new CustomEvent('thanos-picked-target', {
              detail: { feedMode: 'display' }
            }));
          } catch (err) {}
          showDisplayPicker(hit.boxEl);
        }
      };

      const onKey = (e) => {
        if (e.key === 'Escape') cleanup();
      };

      const cleanup = () => {
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('keydown', onKey, true);
        try { box.remove(); tag.remove(); banner.remove(); } catch (e) {}
        tilePickerCleanup = null;
      };

      cancelBtn.onclick = cleanup;
      tilePickerCleanup = cleanup;
      document.addEventListener('mousemove', onMove, true);
      document.addEventListener('click', onClick, true);
      document.addEventListener('keydown', onKey, true);
    } catch (e) {}
  }

  function getDisplayVideoSource() {
    if (displayVideo && displayVideo.readyState >= 2 && displayVideo.videoWidth > 0) {
      if (displayVideo.paused) { try { displayVideo.play().catch(() => {}); } catch (e) {} }
      return displayVideo;
    }
    return null;
  }

  /* ------------------------------------------------------------------ */
  /* getUserMedia override                                               */
  /* ------------------------------------------------------------------ */

  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) return;

  const origGUM = md.getUserMedia.bind(md);

  function handleGUMStream(stream, constraints) {
    if (!stream) return stream;
    const wantsVideo = !!(constraints && constraints.video) &&
      stream.getVideoTracks && stream.getVideoTracks().length > 0;
    const wantsAudio = !!(constraints && constraints.audio) &&
      stream.getAudioTracks && stream.getAudioTracks().length > 0;
    if (!wantsVideo && !wantsAudio) return stream;
    if (!effEnabled()) { if (wantsVideo) report('off'); return stream; }
    return wrapMediaStream(stream, wantsVideo, wantsAudio);
  }

  function getUserMedia(constraints) {
    return origGUM(constraints).then((stream) => {
      try {
        return handleGUMStream(stream, constraints);
      } catch (err) {
        try { console.warn('[ThanosCam] passthrough:', err); } catch (e) {}
        return stream;
      }
    });
  }
  try { Object.defineProperty(getUserMedia, 'name', { value: 'getUserMedia', configurable: true }); } catch (e) {}
  try {
    const fts = Function.prototype.toString;
    if (!Function.prototype.__thanosFts) {
      const patched = function toString() {
        if (this === getUserMedia) return 'function getUserMedia() { [native code] }';
        return fts.call(this);
      };
      Object.defineProperty(Function.prototype, '__thanosFts', { value: true, configurable: true });
      Function.prototype.toString = patched;
    }
  } catch (e) {}

  try { md.getUserMedia = getUserMedia; } catch (e) { return; }
  try {
    if (window.MediaDevices && window.MediaDevices.prototype && window.MediaDevices.prototype.getUserMedia) {
      const protoGUM = window.MediaDevices.prototype.getUserMedia;
      if (!protoGUM.__thanosPatched) {
        const wrappedProtoGUM = function (constraints) {
          if (this === md) return getUserMedia(constraints);
          return protoGUM.call(this, constraints).then((stream) => {
            try { return handleGUMStream(stream, constraints); } catch (e) { return stream; }
          });
        };
        try { Object.defineProperty(wrappedProtoGUM, '__thanosPatched', { value: true }); } catch (e) {}
        window.MediaDevices.prototype.getUserMedia = wrappedProtoGUM;
      }
    }
  } catch (e) {}

  /* ------------------------------------------------------------------ */
  /* Audio pipeline (Voice FX + Ambient Synth + Glitch + Zero-Noise)    */
  /* ------------------------------------------------------------------ */

  const AUDIO_GLITCH_PARAMS = {
    low: { dropP: 0.10, stutterP: 0.08, maxHold: 2, freq: 4200 },
    medium: { dropP: 0.22, stutterP: 0.16, maxHold: 3, freq: 2900 },
    high: { dropP: 0.36, stutterP: 0.24, maxHold: 5, freq: 2200 }
  };

  function syncAudioPipes() {
    for (const ap of audioPipes) {
      if (ap.dead) continue;
      try {
        if (ap.ctx.state === 'suspended') ap.ctx.resume().catch(() => {});
        const nowT = ap.ctx.currentTime;
        if (!effEnabled() || !cfg.audioGlitchOn) {
          ap.delayNode.delayTime.setTargetAtTime(0, nowT, 0.02);
          ap.filterNode.frequency.setTargetAtTime(20000, nowT, 0.02);
        } else {
          const dSec = clamp((cfg.slowDelayMs | 0 || 900) / 1000, 0.15, 2.5);
          const lp = AUDIO_GLITCH_PARAMS[cfg.slowLevel] || AUDIO_GLITCH_PARAMS.medium;
          ap.delayNode.delayTime.setTargetAtTime(dSec, nowT, 0.08);
          ap.filterNode.frequency.setTargetAtTime(lp.freq, nowT, 0.05);
        }
      } catch (e) {}
    }
  }

  function wrapAudioTrack(origTrack) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return origTrack;
      const ctx = new AC({ latencyHint: 'interactive' });
      try { ctx.resume().catch(() => {}); } catch (e) {}

      const src = ctx.createMediaStreamSource(new MediaStream([origTrack]));
      const delayNode = ctx.createDelay(3.0);
      const filterNode = ctx.createBiquadFilter();
      filterNode.type = 'lowpass';
      filterNode.frequency.value = 20000;
      const proc = ctx.createScriptProcessor(2048, 2, 2);
      const dest = ctx.createMediaStreamDestination();

      const PITCH_BUF = 4096;
      const ECHO_BUF = 16384;
      const ap = {
        dead: false,
        origTrack,
        ctx,
        sr: ctx.sampleRate || 48000,
        delayNode,
        filterNode,
        proc,
        // Pitch shifter state (granular dual-tap overlap)
        pBuf: new Float32Array(PITCH_BUF),
        pW: 0,
        pPh: 0,
        // Robot / Echo state
        robPh: 0,
        eBuf: new Float32Array(ECHO_BUF),
        eIdx: 0,
        // Ambient synth state (fan, rain, typing)
        fanLp: 0,
        fanPh: 0,
        rainBp: 0,
        rainPrev: 0,
        typeSamplesLeft: 0,
        typeWait: 2000,
        typeFreq: 2400,
        typeEnv: 0,
        // Slow-internet packet drop / stutter state
        lastL: new Float32Array(2048),
        lastR: new Float32Array(2048),
        dropLeft: 0,
        stutterLeft: 0
      };

      const readFrac = (buf, len, idx) => {
        const i0 = ((idx | 0) % len + len) % len;
        const i1 = (i0 + 1) % len;
        const f = idx - Math.floor(idx);
        return buf[i0] * (1 - f) + buf[i1] * f;
      };

      proc.onaudioprocess = (ev) => {
        const inBuf = ev.inputBuffer;
        const outBuf = ev.outputBuffer;
        const inL = inBuf.getChannelData(0);
        const inR = inBuf.numberOfChannels > 1 ? inBuf.getChannelData(1) : inL;
        const outL = outBuf.getChannelData(0);
        const outR = outBuf.numberOfChannels > 1 ? outBuf.getChannelData(1) : null;
        const n = inL.length;

        if (!effEnabled()) {
          outL.set(inL);
          if (outR) outR.set(inR);
          return;
        }
        if (cfg.micSilent) {
          outL.fill(0);
          if (outR) outR.fill(0);
          return;
        }

        // Stage 1: Voice Changer (processes mono sum cleanly)
        const vfx = cfg.voiceEffect || 'none';
        const amb = cfg.ambientSound || 'none';
        const ambGain = clamp((cfg.ambientVol | 0 || 35) / 100, 0.05, 1.0) * 0.42;

        if (vfx === 'none' && amb === 'none') {
          outL.set(inL);
          if (outR) outR.set(inR);
        } else {
          const sr = ap.sr;
          const win = 1024;
          const rate = vfx === 'deep' ? 0.72 : (vfx === 'high' ? 1.38 : 1);
          const echoDelay = Math.min(ECHO_BUF - 1, Math.round(sr * 0.19));
          const robStep = (2 * Math.PI * 44) / sr;
          const fanStep = (2 * Math.PI * 62) / sr;

          for (let i = 0; i < n; i++) {
            const x = (inL[i] + inR[i]) * 0.5;
            let y = x;

            if (vfx === 'deep' || vfx === 'high') {
              ap.pBuf[ap.pW] = x;
              const d1 = ap.pPh * win;
              const d2 = ((ap.pPh + 0.5) % 1) * win;
              const s1 = readFrac(ap.pBuf, PITCH_BUF, ap.pW - d1);
              const s2 = readFrac(ap.pBuf, PITCH_BUF, ap.pW - d2);
              const w1 = 1 - Math.abs(2 * ap.pPh - 1);
              y = s1 * w1 + s2 * (1 - w1);
              ap.pW = (ap.pW + 1) % PITCH_BUF;
              ap.pPh = ap.pPh + (1 - rate) / win;
              if (ap.pPh >= 1) ap.pPh -= 1;
              else if (ap.pPh < 0) ap.pPh += 1;
            } else if (vfx === 'robot') {
              const mod = 0.35 + 0.65 * Math.sin(ap.robPh);
              ap.robPh += robStep;
              if (ap.robPh > 6.283185) ap.robPh -= 6.283185;
              const combIdx = (ap.eIdx - 512 + ECHO_BUF) % ECHO_BUF;
              const comb = ap.eBuf[combIdx];
              y = Math.tanh((x * mod + comb * 0.42) * 1.4);
              ap.eBuf[ap.eIdx] = y;
              ap.eIdx = (ap.eIdx + 1) % ECHO_BUF;
            } else if (vfx === 'echo') {
              const eRead = (ap.eIdx - echoDelay + ECHO_BUF) % ECHO_BUF;
              const wet = ap.eBuf[eRead];
              ap.eBuf[ap.eIdx] = x + wet * 0.44;
              ap.eIdx = (ap.eIdx + 1) % ECHO_BUF;
              y = x * 0.85 + wet * 0.55;
            }

            // Stage 2: Procedural Ambient Noise Mixer
            if (amb !== 'none') {
              const wn = rand() * 2 - 1;
              let aSig = 0;
              if (amb === 'fan') {
                ap.fanLp = ap.fanLp * 0.94 + wn * 0.06;
                ap.fanPh += fanStep;
                if (ap.fanPh > 6.283185) ap.fanPh -= 6.283185;
                aSig = ap.fanLp * 0.85 + Math.sin(ap.fanPh) * 0.035;
              } else if (amb === 'rain') {
                ap.rainBp = ap.rainBp * 0.84 + wn * 0.16;
                const drop = rand() < 0.0012 ? (rand() * 0.35) : 0;
                aSig = (ap.rainBp - ap.rainPrev * 0.55) * 1.25 + drop;
                ap.rainPrev = ap.rainBp;
              } else if (amb === 'typing') {
                if (ap.typeSamplesLeft > 0) {
                  ap.typeSamplesLeft--;
                  ap.typeEnv *= 0.992;
                  aSig = ap.typeEnv * (wn * 0.55 + Math.sin(ap.typeSamplesLeft * ap.typeFreq / sr * 6.283) * 0.45);
                } else {
                  ap.typeWait--;
                  if (ap.typeWait <= 0) {
                    ap.typeSamplesLeft = Math.round(sr * (0.012 + rand() * 0.014));
                    ap.typeEnv = 0.45 + rand() * 0.45;
                    ap.typeFreq = 1600 + rand() * 2000;
                    const burstPause = rand() < 0.16 ? (0.45 + rand() * 0.85) : (0.075 + rand() * 0.16);
                    ap.typeWait = Math.round(sr * burstPause);
                  }
                }
              }
              y = clamp(y + aSig * ambGain, -0.98, 0.98);
            }

            outL[i] = y;
            if (outR) outR[i] = y;
          }
        }

        // Stage 3: Slow-Internet Voice Glitch ("atak-atak ke" packet drop / stutter)
        if (cfg.audioGlitchOn) {
          const lp = AUDIO_GLITCH_PARAMS[cfg.slowLevel] || AUDIO_GLITCH_PARAMS.medium;
          if (ap.dropLeft > 0) {
            ap.dropLeft--;
            outL.fill(0);
            if (outR) outR.fill(0);
            return;
          }
          if (ap.stutterLeft > 0) {
            ap.stutterLeft--;
            outL.set(ap.lastL);
            if (outR) outR.set(ap.lastR);
            return;
          }
          ap.lastL.set(outL);
          if (outR) ap.lastR.set(outR);
          const r = rand();
          if (r < lp.dropP) ap.dropLeft = 1 + ((rand() * lp.maxHold) | 0);
          else if (r < lp.dropP + lp.stutterP) ap.stutterLeft = 1 + ((rand() * lp.maxHold) | 0);
        }
      };

      src.connect(delayNode);
      delayNode.connect(filterNode);
      filterNode.connect(proc);
      proc.connect(dest);

      const outTrack = dest.stream.getAudioTracks()[0];
      if (!outTrack) {
        try { ctx.close(); } catch (e) {}
        return origTrack;
      }

      audioPipes.add(ap);
      syncAudioPipes();

      const cleanupAudio = () => {
        if (ap.dead) return;
        ap.dead = true;
        audioPipes.delete(ap);
        try { proc.disconnect(); src.disconnect(); delayNode.disconnect(); filterNode.disconnect(); } catch (e) {}
        try { ctx.close(); } catch (e) {}
      };

      const origStop = outTrack.stop.bind(outTrack);
      outTrack.stop = function () {
        try { origTrack.stop(); } catch (e) {}
        cleanupAudio();
        return origStop();
      };
      origTrack.addEventListener('ended', cleanupAudio, { once: true });

      if (origTrack.getSettings) outTrack.getSettings = () => origTrack.getSettings();
      if (origTrack.getCapabilities) outTrack.getCapabilities = () => origTrack.getCapabilities();
      if (origTrack.applyConstraints) {
        outTrack.applyConstraints = (c) => origTrack.applyConstraints(c).catch(() => {});
      }
      try {
        Object.defineProperty(outTrack, 'label', {
          value: origTrack.label || 'ThanosCam Mic',
          configurable: true
        });
      } catch (e) {}

      return outTrack;
    } catch (e) {
      return origTrack;
    }
  }

  async function wrapMediaStream(stream, wantsVideo, wantsAudio) {
    let outStream = null;
    if (wantsVideo) {
      outStream = await wrapStream(stream);
    }
    if (!wantsAudio) return outStream || stream;

    const rawAudio = stream.getAudioTracks();
    const wrappedAudio = rawAudio.map((t) => wrapAudioTrack(t));
    if (outStream) {
      try { outStream.getAudioTracks().forEach((t) => outStream.removeTrack(t)); } catch (e) {}
      wrappedAudio.forEach((t) => { try { outStream.addTrack(t); } catch (e) {} });
      return outStream;
    }
    return new MediaStream(wrappedAudio);
  }

  /* ------------------------------------------------------------------ */
  /* Pipeline creation                                                   */
  /* ------------------------------------------------------------------ */

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  async function wrapStream(stream) {
    ensureIframe();
    syncCfgToFrame();

    const srcTrack = stream.getVideoTracks()[0];
    if (!srcTrack) return stream;

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.srcObject = stream;
    selfVideos.add(video);

    // Start as fast as the camera allows (1.5s safety cap, was 2.5s).
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      const to = setTimeout(fin, 1500);
      if (video.readyState >= 2 && video.videoWidth) { clearTimeout(to); fin(); return; }
      video.addEventListener('canplay', () => { clearTimeout(to); fin(); }, { once: true });
      video.addEventListener('loadedmetadata', () => {
        if (video.videoWidth) { clearTimeout(to); fin(); }
      }, { once: true });
      try { video.play().catch(() => {}); } catch (e) {}
    });
    try { await video.play(); } catch (e) {}

    // If the camera never produced frames, fall back to the raw stream.
    if (video.readyState < 2 || !video.videoWidth) {
      throw new Error('source video not ready');
    }

    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    const scale = Math.min(1, 1280 / vw, 720 / vh);
    const W = Math.max(2, Math.round(vw * scale / 2) * 2);
    const H = Math.max(2, Math.round(vh * scale / 2) * 2);

    const fps = clamp(cfg.fps | 0 || 30, 15, 30);

    // Output + compositing canvases (all GPU-backed, no willReadFrequently).
    const out = makeCanvas(W, H);
    const work = makeCanvas(W, H);
    const person = makeCanvas(W, H);
    const roomOut = makeCanvas(W, H);   // upscaled real-room model
    const blurCache = makeCanvas(W, H); // pre-rendered blurred base

    // Small helper canvases (cheap CPU readback is fine here).
    const mw = 480;
    const mh = Math.max(2, Math.round(480 * H / W / 2) * 2);
    const model = makeCanvas(mw, mh);   // persistent empty-room model
    const mSmall = makeCanvas(mw, mh);  // frame downscaled for model update
    const mMask = makeCanvas(mw, mh);   // mask downscaled for model update
    const sendW = 320;
    const sendH = Math.max(2, Math.round(320 * H / W / 2) * 2);
    const sendC = makeCanvas(sendW, sendH); // downscaled segmentation feed
    const sample = makeCanvas(64, 36);  // tiny frame for dust tinting
    [out, work, person, roomOut, blurCache, model, mSmall, mMask, sendC, sample].forEach((c) => selfCanvases.add(c));

    const pipe = {
      video, out, work, person, roomOut, blurCache,
      model, mSmall, mMask, sendC, sample,
      W, H, mw, mh, sendW, sendH,
      dead: false, armedTs: performance.now(),
      lastSend: 0, lastER: 0, lastBlur: 0,
      erReady: false,
      modelKnown: new Uint8Array(mw * mh),
      modelPx: new Uint8ClampedArray(mw * mh * 3),
      modelId: null, sampleId: null,
      octx: out.getContext('2d'),
      wctx: work.getContext('2d'),
      pctx: person.getContext('2d'),
      roCtx: roomOut.getContext('2d'),
      bcCtx: blurCache.getContext('2d'),
      mctx: model.getContext('2d'),
      msCtx: mSmall.getContext('2d', { willReadFrequently: true }),
      mmCtx: mMask.getContext('2d', { willReadFrequently: true }),
      sCtx: sendC.getContext('2d'),
      xctx: sample.getContext('2d', { willReadFrequently: true })
    };

    pipes.add(pipe);
    startRaf();
    syncCustomVideoState();

    const outStream = out.captureStream(fps);
    try { stream.getAudioTracks().forEach((t) => outStream.addTrack(t)); } catch (e) {}

    const newStream = new MediaStream(outStream.getTracks());
    const outTrack = newStream.getVideoTracks()[0];
    selfStreams.add(newStream);
    trackSelfTrack(outTrack);
    if (typeof newStream.clone === 'function') {
      const origStreamClone = newStream.clone.bind(newStream);
      newStream.clone = function () {
        const c = origStreamClone();
        selfStreams.add(c);
        try { c.getVideoTracks().forEach(trackSelfTrack); } catch (e) {}
        return c;
      };
    }

    // Propagate stop() to the source track & tear the pipeline down.
    const origStop = outTrack.stop.bind(outTrack);
    outTrack.stop = function () {
      try { srcTrack.stop(); } catch (e) {}
      destroyPipe(pipe);
      return origStop();
    };
    srcTrack.addEventListener('ended', () => destroyPipe(pipe));

    // Forward constraints to the real camera track; never reject on our side.
    if (outTrack.applyConstraints) {
      const origAC = outTrack.applyConstraints.bind(outTrack);
      outTrack.applyConstraints = function (c) {
        try { const p = srcTrack.applyConstraints && srcTrack.applyConstraints(c); if (p && p.catch) p.catch(() => {}); } catch (e) {}
        return origAC(c).catch(() => {});
      };
    }

    try {
      Object.defineProperty(outTrack, 'label', {
        value: 'ThanosCam (' + (srcTrack.label || 'camera') + ')', configurable: true
      });
    } catch (e) {}

    syncSnapDetect();
    syncFloatingBar();
    report(
      cfg.feedMode === 'mirror' ? 'mirror-wait'
        : cfg.feedMode === 'display' ? (getDisplayVideoSource() ? 'displaying' : 'display-wait')
        : cfg.feedMode === 'custom-video' ? 'custom-vid'
        : cfg.feedMode === 'loop' ? 'looping'
        : 'armed'
    );
    if (cfg.feedMode === 'display' && !getDisplayVideoSource()) showDisplayPicker();
    return newStream;
  }

  function destroyPipe(pipe) {
    if (!pipe || pipe.dead) return;
    pipe.dead = true;
    pipes.delete(pipe);
    try { pipe.video.srcObject = null; } catch (e) {}
    syncCustomVideoState();
    if (pipes.size === 0) {
      persona.mode = 'visible';
      persona.cells = null;
      particles.length = 0;
      stopLoopRecording(false);
      stopSnapDetect();
      stopDisplayCapture();
      hideDisplayPicker();
      syncFloatingBar();
      report('off');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Master draw loop (rAF + interval + audio-tick for background tabs)  */
  /* ------------------------------------------------------------------ */

  function startRaf() {
    if (rafStarted) return;
    rafStarted = true;
    const raf = () => {
      tickDraw();
      requestAnimationFrame(raf);
    };
    requestAnimationFrame(raf);
    setInterval(tickDraw, 33); // backup when rAF is throttled
  }

  function tickDraw() {
    const now = performance.now();
    if (now - lastDrawTs < 24) return;
    lastDrawTs = now;
    if (!pipes.size && !particles.length) return; // fully idle
    drawAll(now);
  }

  function drawAll(now) {
    // Persona state machine transitions.
    if (persona.mode === 'dissolving') {
      const dur = cfg.effectMode === 'fade' ? Math.min(900, cfg.dissolveMs) : cfg.dissolveMs;
      if (now - persona.since >= dur) {
        persona.mode = 'gone';
        report('vanished');
        scheduleAutoRestore();
      }
    } else if (persona.mode === 'materializing') {
      if (now - persona.since >= 1100) {
        persona.mode = 'visible';
        persona.cells = null;
        if (cfg.feedMode === 'camera') report('armed');
      }
    }

    if (loopRec.active) stepLoopCapture(now);
    for (const pipe of pipes) drawPipe(pipe, now);

    // Particle physics once per frame.
    if (particles.length) stepParticles(0.033);
    updateFloatingBarStatus(now);
  }

  /* ------------------------------------------------------------------ */
  /* Attentive Loop Recorder + Face Privacy + Cam Filters + BRB Overlay  */
  /* ------------------------------------------------------------------ */

  function clearLoopFrames() {
    loopRec.active = false;
    loopRec.capturing = false;
    for (let i = 0; i < loopRec.frames.length; i++) {
      try { loopRec.frames[i].close(); } catch (e) {}
    }
    loopRec.frames = [];
    loopRec.playIdx = 0;
    loopRec.dir = 1;
  }

  function startLoopRecording() {
    const p = pipes.values().next().value;
    if (!p || p.video.readyState < 2) return false;
    clearLoopFrames();
    const durSec = cfg.loopDurationSec | 0;
    loopRec.targetMs = durSec > 0 ? clamp(durSec, 2, 20) * 1000 : 20000;
    loopRec.startedAt = performance.now();
    loopRec.lastCap = 0;
    loopRec.active = true;
    syncFloatingBar();
    return true;
  }

  function stopLoopRecording(autoPlay) {
    if (!loopRec.active) return;
    loopRec.active = false;
    loopRec.capturing = false;
    if (autoPlay && loopRec.frames.length >= 2) {
      loopRec.playIdx = 0;
      loopRec.dir = 1;
      patchCfg({ feedMode: 'loop' });
    }
    syncFloatingBar();
  }

  function stepLoopCapture(now) {
    if (!loopRec.active) return;
    if (now - loopRec.startedAt >= loopRec.targetMs || loopRec.frames.length >= 300) {
      stopLoopRecording(true);
      return;
    }
    if (loopRec.capturing || now - loopRec.lastCap < 66) return;
    const p = pipes.values().next().value;
    if (!p || p.dead || p.video.readyState < 2) return;
    loopRec.lastCap = now;
    loopRec.capturing = true;
    try {
      const vw = p.video.videoWidth || 1280;
      const vh = p.video.videoHeight || 720;
      const maxW = cfg.loopQuality === '720p' ? 1280 : 640;
      const sc = Math.min(1, maxW / vw);
      const cw = Math.max(2, Math.round(vw * sc / 2) * 2);
      const ch = Math.max(2, Math.round(vh * sc / 2) * 2);
      if (!loopRec.capCanvas || loopRec.capCanvas.width !== cw || loopRec.capCanvas.height !== ch) {
        loopRec.capCanvas = makeCanvas(cw, ch);
        selfCanvases.add(loopRec.capCanvas);
        loopRec.capCtx = loopRec.capCanvas.getContext('2d');
      }
      loopRec.capCtx.drawImage(p.video, 0, 0, cw, ch);
      createImageBitmap(loopRec.capCanvas).then((bmp) => {
        if (!loopRec.active) { try { bmp.close(); } catch (e) {} loopRec.capturing = false; return; }
        loopRec.frames.push(bmp);
        loopRec.capturing = false;
      }).catch(() => { loopRec.capturing = false; });
    } catch (e) { loopRec.capturing = false; }
  }

  function getLoopVideoFrame(now) {
    const n = loopRec.frames.length;
    if (!n) return null;
    if (n === 1) return loopRec.frames[0];
    if (now - loopRec.lastStep >= 66) {
      loopRec.lastStep = now;
      if (cfg.loopPingPong !== false) {
        loopRec.playIdx += loopRec.dir;
        if (loopRec.playIdx >= n - 1) { loopRec.playIdx = n - 1; loopRec.dir = -1; }
        else if (loopRec.playIdx <= 0) { loopRec.playIdx = 0; loopRec.dir = 1; }
      } else {
        loopRec.playIdx = (loopRec.playIdx + 1) % n;
        loopRec.dir = 1;
      }
    }
    return loopRec.frames[clamp(loopRec.playIdx, 0, n - 1)] || null;
  }

  function updateFaceBox(now) {
    if (!gMask || (now - gMaskTs > 900)) {
      if (now - faceBox.ts > 1200) faceBox.valid = false;
      return;
    }
    if (now - faceBox.lastScan < 90) return;
    faceBox.lastScan = now;
    try {
      const sw = 64, sh = 36;
      if (!faceBox.scanC) {
        faceBox.scanC = makeCanvas(sw, sh);
        selfCanvases.add(faceBox.scanC);
        faceBox.scanCtx = faceBox.scanC.getContext('2d', { willReadFrequently: true });
      }
      faceBox.scanCtx.clearRect(0, 0, sw, sh);
      faceBox.scanCtx.drawImage(gMask, 0, 0, sw, sh);
      const d = faceBox.scanCtx.getImageData(0, 0, sw, sh).data;
      let minY = sh, maxY = -1;
      for (let y = 0; y < sh; y++) {
        for (let x = 0; x < sw; x++) {
          if (d[(y * sw + x) * 4] > 128) {
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxY <= minY) return;
      const bodyH = maxY - minY + 1;
      const headEndY = Math.min(sh - 1, minY + Math.max(4, Math.round(bodyH * 0.38)));
      let sumX = 0, sumY = 0, cnt = 0, hMinX = sw, hMaxX = -1;
      for (let y = minY; y <= headEndY; y++) {
        for (let x = 0; x < sw; x++) {
          if (d[(y * sw + x) * 4] > 128) {
            sumX += x; sumY += y; cnt++;
            if (x < hMinX) hMinX = x;
            if (x > hMaxX) hMaxX = x;
          }
        }
      }
      if (cnt < 6) return;
      const cx = (sumX / cnt + 0.5) / sw;
      const cy = (sumY / cnt + 0.5) / sh;
      const rx = clamp(((hMaxX - hMinX + 1) / sw) * 0.65, 0.08, 0.28);
      const ry = clamp(((headEndY - minY + 1) / sh) * 0.65, 0.11, 0.34);
      if (!faceBox.valid) {
        faceBox.cx = cx; faceBox.cy = cy; faceBox.rx = rx; faceBox.ry = ry;
        faceBox.valid = true;
      } else {
        faceBox.cx = faceBox.cx * 0.65 + cx * 0.35;
        faceBox.cy = faceBox.cy * 0.65 + cy * 0.35;
        faceBox.rx = faceBox.rx * 0.65 + rx * 0.35;
        faceBox.ry = faceBox.ry * 0.65 + ry * 0.35;
      }
      faceBox.ts = now;
    } catch (e) {}
  }

  function applyFacePrivacy(ctx, src, W, H, pipe) {
    const mode = cfg.facePrivacy;
    if (!mode || mode === 'none' || !faceBox.valid) return;
    const cx = faceBox.cx * W;
    const cy = faceBox.cy * H;
    const rx = faceBox.rx * W;
    const ry = faceBox.ry * H;
    try {
      if (mode === 'blur') {
        ctx.save();
        ctx.beginPath();
        ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        ctx.clip();
        ctx.filter = 'blur(24px)';
        ctx.drawImage(src, 0, 0, W, H);
        ctx.restore();
      } else if (mode === 'pixel') {
        if (!pipe.facePixC) {
          pipe.facePixC = makeCanvas(16, 16);
          pipe.facePixCtx = pipe.facePixC.getContext('2d');
          selfCanvases.add(pipe.facePixC);
        }
        const x0 = clamp(Math.floor(cx - rx), 0, W - 2);
        const y0 = clamp(Math.floor(cy - ry), 0, H - 2);
        const pw = clamp(Math.ceil(rx * 2), 4, W - x0);
        const ph = clamp(Math.ceil(ry * 2), 4, H - y0);
        pipe.facePixCtx.clearRect(0, 0, 16, 16);
        pipe.facePixCtx.drawImage(src, x0, y0, pw, ph, 0, 0, 16, 16);
        ctx.save();
        ctx.beginPath();
        ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        ctx.clip();
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(pipe.facePixC, 0, 0, 16, 16, x0, y0, pw, ph);
        ctx.restore();
      } else if (mode === 'emoji') {
        const size = Math.round(Math.max(rx, ry) * 2.25);
        ctx.save();
        ctx.font = size + 'px "Segoe UI Emoji", "Apple Color Emoji", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(cfg.faceEmoji || '😎', cx, cy);
        ctx.restore();
      }
    } catch (e) {}
  }

  function buildCamFilter() {
    const br = clamp(cfg.camBrightness | 0 || 100, 50, 180);
    const ct = clamp(cfg.camContrast | 0 || 100, 50, 180);
    const f = cfg.camFilter || 'none';
    const parts = [];
    if (br !== 100) parts.push('brightness(' + br + '%)');
    if (ct !== 100) parts.push('contrast(' + ct + '%)');
    if (f === 'bw') parts.push('grayscale(1)');
    else if (f === 'cinema') parts.push('contrast(1.18) saturate(1.25)');
    else if (f === 'warm') parts.push('sepia(0.28) saturate(1.18)');
    return parts.length ? parts.join(' ') : 'none';
  }

  function applyBrbOverlay(ctx, W, H, now) {
    const bm = cfg.brbMode || 'none';
    if (bm === 'none') return;
    let title = cfg.brbText || 'Be right back';
    let sub = '';
    if (bm === 'reconnect') { title = 'Reconnecting...'; sub = 'Poor network connection'; }
    else if (bm === 'lowbw') { title = 'Low Bandwidth'; sub = 'Video paused to save data'; }

    ctx.save();
    ctx.fillStyle = 'rgba(11, 6, 22, 0.72)';
    ctx.fillRect(0, 0, W, H);

    // Subtle spinning loader ring
    const ang = (now / 320) % (Math.PI * 2);
    ctx.strokeStyle = 'rgba(139, 92, 246, 0.35)';
    ctx.lineWidth = Math.max(3, Math.round(H * 0.008));
    ctx.beginPath();
    ctx.arc(W / 2, H / 2 - H * 0.07, Math.round(H * 0.055), 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = '#f5b942';
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(W / 2, H / 2 - H * 0.07, Math.round(H * 0.055), ang, ang + Math.PI * 1.15);
    ctx.stroke();

    ctx.fillStyle = '#f1e9ff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '700 ' + Math.round(H * 0.052) + 'px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(title, W / 2, H / 2 + H * 0.05);
    if (sub) {
      ctx.fillStyle = '#a893c9';
      ctx.font = '500 ' + Math.round(H * 0.03) + 'px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(sub, W / 2, H / 2 + H * 0.115);
    }
    ctx.restore();
  }

  /* ------------------------------------------------------------------ */
  /* Floating Quick-Action Bar (local DOM only, invisible to call)       */
  /* ------------------------------------------------------------------ */

  function syncFloatingBar() {
    const show = !!cfg.floatingBar && effEnabled() && pipes.size > 0;
    if (!show) {
      if (floatBar) { try { floatBar.el.remove(); } catch (e) {} floatBar = null; }
      return;
    }
    if (!floatBar) {
      try {
        const el = document.createElement('div');
        el.setAttribute('data-thanos-ui', '1');
        el.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:2147483645;' +
          'display:flex;align-items:center;gap:5px;padding:6px 9px;border-radius:999px;' +
          'background:rgba(20,9,31,0.9);border:1px solid #5b3b96;color:#f1e9ff;' +
          'box-shadow:0 8px 26px rgba(0,0,0,0.55);font:600 12px/1 "Segoe UI",system-ui,sans-serif;' +
          'backdrop-filter:blur(8px);user-select:none;';

        const mkBtn = (txt, title, onClick) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = txt;
          b.title = title;
          b.style.cssText = 'border:1px solid #3b2663;background:#281744;color:#f1e9ff;' +
            'border-radius:999px;padding:5px 8px;cursor:pointer;font-size:12px;line-height:1;';
          b.onclick = (e) => { e.stopPropagation(); onClick(); };
          return b;
        };

        const handle = document.createElement('span');
        handle.textContent = '⋮⋮';
        handle.title = 'Drag quick bar';
        handle.style.cssText = 'cursor:grab;color:#a893c9;padding:0 3px;font-size:12px;';

        const btnSnap = mkBtn('👊', 'Snap / Restore (Alt+Shift+S)', () => toggleSnap());
        const btnFrz = mkBtn('❄️', 'Freeze Frame (Alt+Shift+F)', () => patchCfg({ freezeOn: !cfg.freezeOn }));
        const btnSlow = mkBtn('📡', 'Slow Internet Video+Voice (Alt+Shift+G)', () => {
          const on = !(cfg.slowVideoOn || cfg.audioGlitchOn);
          patchCfg({ slowVideoOn: on, audioGlitchOn: on });
        });
        const btnSil = mkBtn('🔇', 'Zero-Noise Silent Mic (Alt+Shift+M)', () => patchCfg({ micSilent: !cfg.micSilent }));
        const btnLoop = mkBtn('⏺️', 'Record / Play Attentive Loop', () => {
          if (loopRec.active) stopLoopRecording(true);
          else if (cfg.feedMode === 'loop') patchCfg({ feedMode: 'camera' });
          else startLoopRecording();
        });
        const btnFace = mkBtn('🎭', 'Toggle Face Blur Privacy', () => {
          patchCfg({ facePrivacy: cfg.facePrivacy === 'none' ? 'blur' : 'none' });
        });
        const tag = document.createElement('span');
        tag.style.cssText = 'font-size:10.5px;color:#f5b942;padding:0 4px;font-weight:700;';
        const btnMin = mkBtn('—', 'Collapse / Expand', () => {
          floatBarCollapsed = !floatBarCollapsed;
          syncFloatingBar();
        });

        el.append(handle, btnSnap, btnFrz, btnSlow, btnSil, btnLoop, btnFace, tag, btnMin);

        // Simple drag
        let drag = null;
        handle.onmousedown = (ev) => {
          ev.preventDefault();
          const r = el.getBoundingClientRect();
          drag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top };
          el.style.right = 'auto';
          el.style.bottom = 'auto';
          el.style.left = r.left + 'px';
          el.style.top = r.top + 'px';
        };
        window.addEventListener('mousemove', (ev) => {
          if (!drag) return;
          el.style.left = clamp(ev.clientX - drag.dx, 4, window.innerWidth - 80) + 'px';
          el.style.top = clamp(ev.clientY - drag.dy, 4, window.innerHeight - 40) + 'px';
        });
        window.addEventListener('mouseup', () => { drag = null; });

        (document.body || document.documentElement).appendChild(el);
        floatBar = { el, btnSnap, btnFrz, btnSlow, btnSil, btnLoop, btnFace, tag, btnMin };
      } catch (e) { return; }
    }

    const paintToggle = (btn, active) => {
      btn.style.borderColor = active ? '#f5b942' : '#3b2663';
      btn.style.background = active ? 'rgba(139,92,246,0.45)' : '#281744';
    };
    const kids = [floatBar.btnSnap, floatBar.btnFrz, floatBar.btnSlow, floatBar.btnSil, floatBar.btnLoop, floatBar.btnFace, floatBar.tag];
    kids.forEach((k) => { k.style.display = floatBarCollapsed ? 'none' : ''; });
    floatBar.btnMin.textContent = floatBarCollapsed ? '⚡' : '—';

    paintToggle(floatBar.btnSnap, persona.mode === 'gone' || persona.mode === 'dissolving');
    paintToggle(floatBar.btnFrz, !!cfg.freezeOn);
    paintToggle(floatBar.btnSlow, !!(cfg.slowVideoOn || cfg.audioGlitchOn));
    paintToggle(floatBar.btnSil, !!cfg.micSilent);
    paintToggle(floatBar.btnLoop, loopRec.active || cfg.feedMode === 'loop');
    paintToggle(floatBar.btnFace, cfg.facePrivacy && cfg.facePrivacy !== 'none');
  }

  function updateFloatingBarStatus(now) {
    if (!floatBar) return;
    if (loopRec.active) {
      const sec = ((now - loopRec.startedAt) / 1000).toFixed(1);
      floatBar.tag.textContent = 'REC ' + sec + 's';
      floatBar.btnLoop.textContent = '⏹️';
    } else {
      floatBar.btnLoop.textContent = '⏺️';
      const flags = [];
      if (cfg.freezeOn) flags.push('FRZ');
      if (cfg.micSilent) flags.push('0-MIC');
      if (cfg.slowVideoOn || cfg.audioGlitchOn) flags.push('LAG');
      if (cfg.feedMode === 'loop') flags.push('LOOP');
      floatBar.tag.textContent = flags.join(' · ');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Per-pipeline rendering                                              */
  /* ------------------------------------------------------------------ */

  const VIDEO_GLITCH_PARAMS = {
    low: { stepMs: 110, freezeP: 0.25, pixP: 0.14, tearP: 0.12 },
    medium: { stepMs: 200, freezeP: 0.45, pixP: 0.34, tearP: 0.24 },
    high: { stepMs: 360, freezeP: 0.68, pixP: 0.54, tearP: 0.40 }
  };

  function ensureSlowNetBuffers(pipe) {
    if (pipe.stage) return;
    const { W, H } = pipe;
    pipe.stage = makeCanvas(W, H);
    pipe.stageCtx = pipe.stage.getContext('2d');
    const gw = Math.min(W, 640);
    const gh = Math.max(2, Math.round(gw * H / W / 2) * 2);
    pipe.gw = gw;
    pipe.gh = gh;
    pipe.glitchRing = [];
    for (let i = 0; i < 24; i++) {
      const c = makeCanvas(gw, gh);
      selfCanvases.add(c);
      pipe.glitchRing.push({ c, ctx: c.getContext('2d'), ts: 0 });
    }
    pipe.ringHead = 0;
    pipe.ringCount = 0;
    pipe.lastRingPush = 0;
    pipe.freezeUntil = 0;
    pipe.pixC = makeCanvas(112, 64);
    pipe.pixCtx = pipe.pixC.getContext('2d');
    selfCanvases.add(pipe.stage);
    selfCanvases.add(pipe.pixC);
  }

  function applySlowNetVideo(pipe, now, outCtx) {
    const { W, H } = pipe;
    if (now - pipe.lastRingPush >= 70) {
      pipe.lastRingPush = now;
      const slot = pipe.glitchRing[pipe.ringHead];
      try { slot.ctx.drawImage(pipe.stage, 0, 0, pipe.gw, pipe.gh); } catch (e) {}
      slot.ts = now;
      pipe.ringHead = (pipe.ringHead + 1) % pipe.glitchRing.length;
      if (pipe.ringCount < pipe.glitchRing.length) pipe.ringCount++;
    }

    if (now < pipe.freezeUntil) return;

    const delayMs = clamp(cfg.slowDelayMs | 0 || 900, 150, 2500);
    const lp = VIDEO_GLITCH_PARAMS[cfg.slowLevel] || VIDEO_GLITCH_PARAMS.medium;
    const targetTs = now - delayMs * (0.65 + rand() * 0.55);

    let chosen = pipe.stage;
    if (pipe.ringCount > 1) {
      let best = null;
      let bestDiff = Infinity;
      for (let i = 0; i < pipe.ringCount; i++) {
        const it = pipe.glitchRing[i];
        if (!it.ts) continue;
        const diff = Math.abs(it.ts - targetTs);
        if (diff < bestDiff) { bestDiff = diff; best = it.c; }
      }
      if (best) chosen = best;
    }

    let holdMs = lp.stepMs * (0.6 + rand() * 1.1);
    if (rand() < lp.freezeP) holdMs += delayMs * (0.4 + rand() * 0.75);
    pipe.freezeUntil = now + holdMs;

    try {
      if (rand() < lp.pixP) {
        pipe.pixCtx.drawImage(chosen, 0, 0, pipe.pixC.width, pipe.pixC.height);
        outCtx.save();
        outCtx.imageSmoothingEnabled = false;
        outCtx.drawImage(pipe.pixC, 0, 0, W, H);
        outCtx.restore();
      } else {
        outCtx.drawImage(chosen, 0, 0, W, H);
      }
      if (rand() < lp.tearP) {
        const slices = 2 + ((rand() * 3) | 0);
        for (let s = 0; s < slices; s++) {
          const sh = 10 + ((rand() * 24) | 0);
          const sy = (rand() * Math.max(1, H - sh)) | 0;
          const dx = ((rand() - 0.5) * 32) | 0;
          outCtx.drawImage(chosen, 0, Math.round(sy * chosen.height / H), chosen.width, Math.max(1, Math.round(sh * chosen.height / H)),
            dx, sy, W, sh);
        }
      }
    } catch (e) {}
  }

  function drawPipe(pipe, now) {
    if (pipe.dead || pipe.video.readyState < 2) return;
    const on = effEnabled();
    const realOctx = pipe._realOctx || (pipe._realOctx = pipe.octx);
    const useSlow = !!cfg.slowVideoOn && on;
    const useBrb = !!(cfg.brbMode && cfg.brbMode !== 'none') && on;
    const useFreeze = !!cfg.freezeOn && on;

    if (!useFreeze) pipe.freezeValid = false;

    if (useSlow || useBrb || useFreeze) {
      ensureSlowNetBuffers(pipe);
      if (useFreeze) {
        report('frozen');
        if (!pipe.freezeC) {
          pipe.freezeC = makeCanvas(pipe.W, pipe.H);
          pipe.freezeCtx = pipe.freezeC.getContext('2d');
          selfCanvases.add(pipe.freezeC);
        }
        if (!pipe.freezeValid) {
          pipe.octx = pipe.freezeCtx;
          try { drawPipeCore(pipe, now); } finally { pipe.octx = realOctx; }
          pipe.freezeValid = true;
        }
        pipe.stageCtx.drawImage(pipe.freezeC, 0, 0);
      } else {
        pipe.octx = pipe.stageCtx;
        try { drawPipeCore(pipe, now); } finally { pipe.octx = realOctx; }
      }
      if (useBrb) applyBrbOverlay(pipe.stageCtx, pipe.W, pipe.H, now);
      if (useSlow) applySlowNetVideo(pipe, now, realOctx);
      else realOctx.drawImage(pipe.stage, 0, 0);
    } else {
      pipe.octx = realOctx;
      pipe.freezeUntil = 0;
      drawPipeCore(pipe, now);
    }
  }

  function drawPipeCore(pipe, now) {
    if (pipe.dead || pipe.video.readyState < 2) return;
    const { W, H } = pipe;
    const on = effEnabled();
    const mode = persona.mode;

    // Bypass: extension or site disabled -> raw passthrough, zero processing.
    if (!on) {
      report('off');
      try { pipe.octx.drawImage(pipe.video, 0, 0, W, H); } catch (e) {}
      return;
    }

    // Alternate feed modes: Mirror, Display/Tab, Custom video, or Attentive Loop (never show live face unless loop).
    if (cfg.feedMode === 'mirror' || cfg.feedMode === 'display' ||
        cfg.feedMode === 'custom-video' || cfg.feedMode === 'loop') {
      const isMirror = cfg.feedMode === 'mirror';
      const isDisplay = cfg.feedMode === 'display';
      const isLoop = cfg.feedMode === 'loop';
      const fg = isMirror ? pickMirrorVideo(now)
        : isDisplay ? getDisplayVideoSource()
        : isLoop ? getLoopVideoFrame(now)
        : getCustomVideoSource();
      if (mode === 'visible') {
        report(
          isMirror ? (fg ? 'mirroring' : 'mirror-wait')
            : isDisplay ? (fg ? 'displaying' : 'display-wait')
            : isLoop ? (fg ? 'looping' : 'armed')
            : 'custom-vid'
        );
        if (fg) {
          try { drawTransformed(pipe.octx, fg, W, H, false, true, isLoop); } catch (e) {
            pipe.octx.fillStyle = '#0b0616';
            pipe.octx.fillRect(0, 0, W, H);
          }
        } else {
          pipe.octx.fillStyle = '#0b0616';
          pipe.octx.fillRect(0, 0, W, H);
        }
        drawParticlesTo(pipe.octx);
        return;
      }

      if (mode === 'gone') {
        drawBase(pipe, now);
        drawParticlesTo(pipe.octx);
        return;
      }

      // Dissolving / materializing with alternate foreground.
      if (fg) {
        try { drawTransformed(pipe.wctx, fg, W, H, false, true, isLoop); } catch (e) {
          pipe.wctx.fillStyle = '#0b0616';
          pipe.wctx.fillRect(0, 0, W, H);
        }
      } else {
        pipe.wctx.fillStyle = '#0b0616';
        pipe.wctx.fillRect(0, 0, W, H);
      }

      drawBase(pipe, now);
      const p = pipe.pctx;
      p.globalCompositeOperation = 'source-over';
      p.clearRect(0, 0, W, H);
      p.drawImage(pipe.work, 0, 0);

      let alpha = 1;
      if (mode === 'dissolving') {
        const dur = cfg.effectMode === 'fade' ? Math.min(900, cfg.dissolveMs) : cfg.dissolveMs;
        const T = clamp((now - persona.since) / Math.max(300, dur), 0, 1);
        if (cfg.effectMode === 'fade') alpha = 1 - T;
        else applyCellDissolve(pipe, T, now);
      } else if (mode === 'materializing') {
        const T = clamp((now - persona.since) / 1100, 0, 1);
        alpha = T;
        spawnSparkles(T);
      }

      pipe.octx.save();
      pipe.octx.globalAlpha = clamp(alpha, 0, 1);
      pipe.octx.drawImage(pipe.person, 0, 0);
      pipe.octx.restore();
      drawParticlesTo(pipe.octx);
      return;
    }

    if (mode === 'visible') report('armed');

    // Feed the segmentation engine (downscaled + throttled to ~15 fps).
    maybeSendFrame(pipe, now);
    updateFaceBox(now);

    const hasTransform = !!(cfg.mirrorFlipH || cfg.mirrorFlipV || (cfg.mirrorRotate | 0));
    const camFilterStr = buildCamFilter();
    const zoom = clamp(parseFloat(cfg.camZoom) || 1, 1, 2.5);
    const hasCamAdjust = zoom > 1.02 || camFilterStr !== 'none';
    const hasFacePriv = !!(cfg.facePrivacy && cfg.facePrivacy !== 'none');

    // TRUE passthrough: visible + "None" background + no transforms/filters/privacy -> camera as-is.
    if (mode === 'visible' && cfg.bgMode === 'none' && !hasTransform && !hasCamAdjust && !hasFacePriv) {
      try { pipe.octx.drawImage(pipe.video, 0, 0, W, H); } catch (e) { return; }
      updateRoomModel(pipe, now);
      drawParticlesTo(pipe.octx);
      return;
    }

    // Draw adjusted camera into pipe.work (unflipped so gMask & faceBox align).
    try {
      drawCamSource(pipe.wctx, pipe.video, W, H, zoom, camFilterStr);
    } catch (e) { return; }

    if (hasFacePriv) applyFacePrivacy(pipe.wctx, pipe.work, W, H, pipe);

    if (mode === 'visible' && cfg.bgMode === 'none') {
      if (hasTransform) drawTransformed(pipe.octx, pipe.work, W, H, false, true, false);
      else pipe.octx.drawImage(pipe.work, 0, 0);
      updateRoomModel(pipe, now);
      drawParticlesTo(pipe.octx);
      return;
    }

    updateRoomModel(pipe, now);
    drawBase(pipe, now);

    if (mode === 'gone') {
      drawParticlesTo(pipe.octx);
      return;
    }

    // Person cutout.
    const hasMask = !!gMask && (now - gMaskTs < 700);
    const degrade = !hasMask && (now - pipe.armedTs > 6000);
    const p = pipe.pctx;
    p.globalCompositeOperation = 'source-over';
    p.clearRect(0, 0, W, H);
    p.drawImage(pipe.work, 0, 0);
    if (degrade) {
      // No segmentation available: treat whole frame as person.
      p.globalCompositeOperation = 'destination-in';
      p.fillStyle = '#fff';
      p.fillRect(0, 0, W, H);
    } else if (hasMask) {
      p.globalCompositeOperation = 'destination-in';
      p.imageSmoothingEnabled = true;
      p.drawImage(gMask, 0, 0, W, H);
    } else {
      // Waiting for the first mask: show raw frame.
      if (hasTransform) drawTransformed(pipe.octx, pipe.work, W, H, false, false, false);
      else pipe.octx.drawImage(pipe.work, 0, 0);
      drawParticlesTo(pipe.octx);
      return;
    }
    p.globalCompositeOperation = 'source-over';

    let alpha = 1;
    if (mode === 'dissolving') {
      const dur = cfg.effectMode === 'fade' ? Math.min(900, cfg.dissolveMs) : cfg.dissolveMs;
      const T = clamp((now - persona.since) / Math.max(300, dur), 0, 1);
      if (cfg.effectMode === 'fade') {
        alpha = 1 - T;
      } else {
        applyCellDissolve(pipe, T, now);
      }
    } else if (mode === 'materializing') {
      const T = clamp((now - persona.since) / 1100, 0, 1);
      alpha = T;
      spawnSparkles(T);
    }

    pipe.octx.save();
    pipe.octx.globalAlpha = clamp(alpha, 0, 1);
    if (hasTransform) drawTransformed(pipe.octx, pipe.person, W, H, false, false, false);
    else pipe.octx.drawImage(pipe.person, 0, 0);
    pipe.octx.restore();
    drawParticlesTo(pipe.octx);
  }

  function drawBase(pipe, now) {
    const { W, H } = pipe;
    const o = pipe.octx;

    if (cfg.bgMode === 'solid') {
      o.fillStyle = cfg.bgSolid || '#2a1a4a';
      o.fillRect(0, 0, W, H);
      return;
    }
    if (cfg.bgMode === 'preset' || cfg.bgMode === 'custom') {
      if (bgImg) {
        drawCover(o, bgImg, W, H);
      } else {
        o.fillStyle = '#160b28';
        o.fillRect(0, 0, W, H);
      }
      return;
    }
    if (cfg.bgMode === 'custom-video') {
      const vid = getCustomVideoSource();
      if (vid) {
        try { drawCover(o, vid, W, H); } catch (e) {
          o.fillStyle = '#160b28';
          o.fillRect(0, 0, W, H);
        }
      } else {
        o.fillStyle = '#160b28';
        o.fillRect(0, 0, W, H);
      }
      return;
    }

    // Never touch pipe.work (real camera) when feedMode is mirror or custom-video.
    if (cfg.feedMode !== 'camera') {
      o.fillStyle = '#0b0616';
      o.fillRect(0, 0, W, H);
      return;
    }

    // 'none' | 'blur'
    if (pipe.erReady) {
      if (cfg.bgMode === 'blur') {
        refreshBlurCache(pipe, now, pipe.roomOut);
        o.drawImage(pipe.blurCache, 0, 0);
      } else {
        // The real room, auto-filled where the person used to be.
        o.drawImage(pipe.roomOut, 0, 0);
      }
      return;
    }

    // Model not ready yet (first ~1s): blurred-frame emergency fallback.
    refreshBlurCache(pipe, now, pipe.work);
    o.drawImage(pipe.blurCache, 0, 0);
  }

  // Blurred base is re-rendered at ~8 fps, never per frame.
  function refreshBlurCache(pipe, now, src) {
    if (now - pipe.lastBlur < 120) return;
    pipe.lastBlur = now;
    const { W, H } = pipe;
    const b = pipe.bcCtx;
    b.save();
    b.filter = 'blur(22px)';
    const s = 1.12; // overscan so blurred edges stay inside the frame
    b.drawImage(src, -W * (s - 1) / 2, -H * (s - 1) / 2, W * s, H * s);
    b.restore();
  }

  function drawCover(ctx, img, W, H) {
    const iw = img.videoWidth || img.width || 16;
    const ih = img.videoHeight || img.height || 9;
    const s = Math.max(W / iw, H / ih);
    const dw = iw * s, dh = ih * s;
    ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
  }

  function drawContain(ctx, src, W, H) {
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, W, H);
    const sw = src.videoWidth || src.width || 16;
    const sh = src.videoHeight || src.height || 9;
    const s = Math.min(W / sw, H / sh);
    const dw = sw * s, dh = sh * s;
    ctx.drawImage(src, (W - dw) / 2, (H - dh) / 2, dw, dh);
  }

  function drawCamSource(ctx, src, W, H, zoom, filterStr) {
    const sw = src.videoWidth || src.width || 16;
    const sh = src.videoHeight || src.height || 9;
    const z = clamp(zoom || 1, 1, 2.5);
    const cw = sw / z;
    const ch = sh / z;
    const cx = (sw - cw) / 2;
    const cy = (sh - ch) / 2;
    ctx.save();
    if (filterStr && filterStr !== 'none') ctx.filter = filterStr;
    ctx.drawImage(src, cx, cy, cw, ch, 0, 0, W, H);
    ctx.restore();
  }

  function drawTransformed(ctx, src, W, H, cover, clearBg, allowCamAdjust) {
    const flipH = !!cfg.mirrorFlipH;
    const flipV = !!cfg.mirrorFlipV;
    const rot = ((cfg.mirrorRotate | 0) % 360 + 360) % 360;
    if (clearBg) {
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, W, H);
    }
    const sw = src.videoWidth || src.width || 16;
    const sh = src.videoHeight || src.height || 9;
    const z = allowCamAdjust ? clamp(parseFloat(cfg.camZoom) || 1, 1, 2.5) : 1;
    const cw = sw / z;
    const ch = sh / z;
    const sx = (sw - cw) / 2;
    const sy = (sh - ch) / 2;
    const swap = (rot === 90 || rot === 270);
    const availW = swap ? H : W;
    const availH = swap ? W : H;
    const s = cover ? Math.max(availW / cw, availH / ch) : Math.min(availW / cw, availH / ch);
    const dw = cw * s, dh = ch * s;
    const fStr = allowCamAdjust ? buildCamFilter() : 'none';
    ctx.save();
    if (fStr && fStr !== 'none') ctx.filter = fStr;
    ctx.translate(W / 2, H / 2);
    if (flipH) ctx.scale(-1, 1);
    if (flipV) ctx.scale(1, -1);
    if (rot) ctx.rotate(rot * Math.PI / 180);
    ctx.drawImage(src, sx, sy, cw, ch, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
  }

  /* ------------------------------------------------------------------ */
  /* Segmentation feed (downscaled, ~15 fps)                             */
  /* ------------------------------------------------------------------ */

  function maybeSendFrame(pipe, now) {
    if (!iframeReady || now - pipe.lastSend < 66) return;
    pipe.lastSend = now;
    try {
      const zoom = clamp(parseFloat(cfg.camZoom) || 1, 1, 2.5);
      if (zoom > 1.02) {
        const sw = pipe.video.videoWidth || 16;
        const sh = pipe.video.videoHeight || 9;
        const cw = sw / zoom, ch = sh / zoom;
        pipe.sCtx.drawImage(pipe.video, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, pipe.sendW, pipe.sendH);
      } else {
        pipe.sCtx.drawImage(pipe.video, 0, 0, pipe.sendW, pipe.sendH);
      }
      createImageBitmap(pipe.sendC).then((bmp) => {
        sendToFrame({ t: 'frame', bmp }, [bmp]);
      }).catch(() => {});
    } catch (e) {}
  }

  /* ------------------------------------------------------------------ */
  /* Real-room model (onion-peel background reconstruction)               */
  /*                                                                      */
  /* A persistent 480px model of the room WITHOUT the person:             */
  /*  - every ~420ms, camera pixels where the mask says "background"      */
  /*    are latched into the model (slightly blended to denoise),         */
  /*  - pixels covered by the person keep whatever the model last knew,   */
  /*  - never-seen pixels are diffusion-filled from known neighbours.     */
  /* So the room behind you accumulates as you move; when you vanish,     */
  /* the actual room shows - not a blur.                                  */
  /* ------------------------------------------------------------------ */

  function updateRoomModel(pipe, now) {
    if (now - pipe.lastER < 420) return;
    // Freeze while vanished/dissolving: the room locks at the vanish moment
    // and can never learn a ghost of the (hidden) person.
    if (persona.mode !== 'visible') return;
    const fresh = !!gMask && (now - gMaskTs < 900);
    pipe.lastER = now;
    if (!fresh) return; // never poison the model with a stale mask

    const { mw, mh } = pipe;
    const n = mw * mh;
    const s = pipe.msCtx, m = pipe.mmCtx;

    try {
      s.filter = 'blur(1px)';
      s.drawImage(pipe.video, 0, 0, mw, mh);
      s.filter = 'none';
      m.clearRect(0, 0, mw, mh);
      m.drawImage(gMask, 0, 0, mw, mh);

      const fid = s.getImageData(0, 0, mw, mh);
      const mid = m.getImageData(0, 0, mw, mh);
      const fp = fid.data, mp = mid.data;
      const px = pipe.modelPx;
      const known = pipe.modelKnown;

      // 1. Latch real background pixels.
      for (let i = 0; i < n; i++) {
        const v = mp[i * 4] * 0.299 + mp[i * 4 + 1] * 0.587 + mp[i * 4 + 2] * 0.114;
        if (v > 115) continue; // person (or soft edge): keep model value
        const q = i * 3;
        if (known[i]) {
          // blend to denoise; fast enough convergence
          px[q] = px[q] * 0.35 + fp[i * 4] * 0.65;
          px[q + 1] = px[q + 1] * 0.35 + fp[i * 4 + 1] * 0.65;
          px[q + 2] = px[q + 2] * 0.35 + fp[i * 4 + 2] * 0.65;
        } else {
          px[q] = fp[i * 4];
          px[q + 1] = fp[i * 4 + 1];
          px[q + 2] = fp[i * 4 + 2];
          known[i] = 1;
        }
      }

      // 2. Diffusion-fill never-seen pixels (usually just the person area).
      const nb = [-1, 1, -mw, mw, -mw - 1, -mw + 1, mw - 1, mw + 1];
      for (let pass = 0; pass < 12; pass++) {
        const newly = [];
        for (let i = 0; i < n; i++) {
          if (known[i]) continue;
          let a = 0, b = 0, c = 0, k = 0;
          const cx = i % mw;
          for (let j = 0; j < 8; j++) {
            const idx = i + nb[j];
            if (idx < 0 || idx >= n) continue;
            if ((cx === 0 && (j === 0 || j === 4 || j === 5)) ||
                (cx === mw - 1 && (j === 1 || j === 6 || j === 7))) continue;
            if (!known[idx]) continue;
            a += px[idx * 3]; b += px[idx * 3 + 1]; c += px[idx * 3 + 2]; k++;
          }
          if (k) newly.push(i, a / k, b / k, c / k);
        }
        for (let u = 0; u < newly.length; u += 4) {
          const i = newly[u];
          known[i] = 1;
          px[i * 3] = newly[u + 1];
          px[i * 3 + 1] = newly[u + 2];
          px[i * 3 + 2] = newly[u + 3];
        }
        if (!newly.length) break;
      }

      // 3. Write the model out (reused ImageData buffer).
      if (!pipe.modelId) pipe.modelId = pipe.mctx.createImageData(mw, mh);
      const od = pipe.modelId, op = od.data;
      for (let i = 0; i < n; i++) {
        const q = i * 3, r = i * 4;
        op[r] = px[q]; op[r + 1] = px[q + 1]; op[r + 2] = px[q + 2]; op[r + 3] = 255;
      }
      pipe.mctx.putImageData(od, 0, 0);

      // 4. Upscale to output size with a whisper of blur.
      const e = pipe.roCtx;
      e.imageSmoothingEnabled = true;
      e.filter = 'blur(1.5px)';
      e.drawImage(pipe.model, 0, 0, pipe.W, pipe.H);
      e.filter = 'none';
      pipe.erReady = true;
    } catch (err) {
      /* keep previous model on transient failure */
    }
  }

  /* ------------------------------------------------------------------ */
  /* Thanos dust: cell grid dissolve + particle system                   */
  /* ------------------------------------------------------------------ */

  const CELL_COLS = 34;
  const CELL_ROWS = 19;

  function ensureCells() {
    if (persona.cells && persona.runId === persona.cellsRun) return;
    const cells = new Float32Array(CELL_COLS * CELL_ROWS);
    for (let r = 0; r < CELL_ROWS; r++) {
      for (let c = 0; c < CELL_COLS; c++) {
        // Top of the body turns to dust first, with randomness.
        cells[r * CELL_COLS + c] = (1 - r / (CELL_ROWS - 1)) * 0.62 + rand() * 0.38;
      }
    }
    persona.cells = cells;
    persona.cellsRun = persona.runId;
    persona.cellsSpawned = new Uint8Array(CELL_COLS * CELL_ROWS);
  }

  function applyCellDissolve(pipe, T, now) {
    ensureCells();
    const { W, H } = pipe;
    const cw = W / CELL_COLS, chh = H / CELL_ROWS;
    const p = pipe.pctx;
    const spawned = persona.cellsSpawned;

    // One tiny readback per frame for particle tinting (was per particle!).
    try {
      pipe.xctx.drawImage(pipe.work, 0, 0, 64, 36);
      pipe.sampleId = pipe.xctx.getImageData(0, 0, 64, 36);
    } catch (e) {}

    p.save();
    p.globalCompositeOperation = 'destination-out';
    for (let r = 0; r < CELL_ROWS; r++) {
      for (let c = 0; c < CELL_COLS; c++) {
        const i = r * CELL_COLS + c;
        const a = clamp((T - persona.cells[i]) / 0.16, 0, 1);
        if (a <= 0) continue;
        p.globalAlpha = a;
        p.fillStyle = '#000';
        p.fillRect(Math.floor(c * cw), Math.floor(r * chh), Math.ceil(cw) + 1, Math.ceil(chh) + 1);

        if (persona.mode === 'dissolving' && !spawned[i] && a > 0.25) {
          spawned[i] = 1;
          spawnDust(pipe, c * cw + cw / 2, r * chh + chh / 2, cw, chh);
        }
      }
    }
    p.restore();
    p.globalAlpha = 1;
  }

  function sampleColor(pipe, x, y) {
    let r = 230, g = 190, b = 120;
    const id = pipe.sampleId;
    if (id) {
      const ix = clamp((x / pipe.W * 64) | 0, 0, 63);
      const iy = clamp((y / pipe.H * 36) | 0, 0, 35);
      const o = (iy * 64 + ix) * 4;
      r = id.data[o]; g = id.data[o + 1]; b = id.data[o + 2];
    }
    // Warm golden dust tint.
    return 'rgb(' + ((r * 0.55 + 255 * 0.45) | 0) + ',' +
      ((g * 0.5 + 205 * 0.5) | 0) + ',' + ((b * 0.4 + 120 * 0.6) | 0) + ')';
  }

  function spawnDust(pipe, cx, cy, cw, chh) {
    const nMap = { low: 2, medium: 4, high: 6 };
    const n = nMap[cfg.particles] || 5;
    if (particles.length > 4200) return;
    for (let i = 0; i < n; i++) {
      const x = cx + (rand() - 0.5) * cw;
      const y = cy + (rand() - 0.5) * chh;
      particles.push({
        x, y,
        vx: (rand() - 0.5) * 38,
        vy: -(26 + rand() * 84),
        life: 0.7 + rand() * 0.9,
        age: 0,
        size: 1 + rand() * 2.6,
        col: sampleColor(pipe, x, y)
      });
    }
  }

  function spawnSparkles(T) {
    if (particles.length > 800 || rand() > 0.5) return;
    const n = 2;
    for (let i = 0; i < n; i++) {
      particles.push({
        x: pipeW() * (0.2 + rand() * 0.6),
        y: pipeH() * (0.2 + rand() * 0.6),
        vx: (rand() - 0.5) * 14,
        vy: -(8 + rand() * 22),
        life: 0.4 + rand() * 0.5,
        age: 0,
        size: 1 + rand() * 2,
        col: 'rgb(255,224,130)'
      });
    }
  }

  // Sparkles spawn across the first live pipeline's frame.
  function pipeW() { const p = pipes.values().next().value; return p ? p.W : 640; }
  function pipeH() { const p = pipes.values().next().value; return p ? p.H : 360; }

  function stepParticles(dt) {
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.age += dt;
      if (p.age >= p.life) { particles.splice(i, 1); continue; }
      p.vy -= 16 * dt;
      p.vx *= 0.995;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
    }
  }

  function drawParticlesTo(ctx) {
    if (!particles.length) return;
    ctx.save();
    for (const p of particles) {
      const a = 1 - p.age / p.life;
      if (a <= 0) continue;
      ctx.globalAlpha = a * 0.95;
      ctx.fillStyle = p.col;
      ctx.fillRect(p.x, p.y, p.size, p.size);
    }
    ctx.restore();
    ctx.globalAlpha = 1;
  }

  /* ------------------------------------------------------------------ */
  /* Persona actions                                                     */
  /* ------------------------------------------------------------------ */

  function clearAutoRestore() {
    if (persona.autoTimer) { clearTimeout(persona.autoTimer); persona.autoTimer = 0; }
  }

  function scheduleAutoRestore() {
    clearAutoRestore();
    const m = cfg.autoRestoreMin | 0;
    if (m > 0 && persona.mode === 'gone') {
      persona.autoTimer = setTimeout(() => { startMaterialize(); }, m * 60000);
    }
  }

  function startDissolve() {
    if (!pipes.size) return;
    clearAutoRestore();
    if (persona.mode === 'visible' || persona.mode === 'materializing') {
      persona.mode = 'dissolving';
      persona.since = performance.now();
      persona.runId++;
      ensureCells();
      report('vanishing');
    }
  }

  function startMaterialize() {
    clearAutoRestore();
    if (persona.mode === 'gone' || persona.mode === 'dissolving') {
      persona.mode = 'materializing';
      persona.since = performance.now();
      report('restoring');
    }
  }

  function toggleSnap() {
    if (persona.mode === 'gone' || persona.mode === 'dissolving') startMaterialize();
    else startDissolve();
  }

  window.addEventListener('thanos-query-loop', (e) => {
    const reqId = e && e.detail && e.detail.reqId;
    const status = {
      recording: loopRec.active,
      frames: loopRec.frames.length,
      elapsedMs: loopRec.active ? Math.max(0, Math.round(performance.now() - loopRec.startedAt)) : 0,
      targetMs: loopRec.targetMs,
      armed: pipes.size > 0
    };
    try {
      window.dispatchEvent(new CustomEvent('thanos-loop-reply', { detail: { reqId, status } }));
    } catch (err) {}
  });

  window.addEventListener('thanos-cmd', (e) => {
    const a = String(e.detail || '');
    if (a === 'snap') startDissolve();
    else if (a === 'restore') startMaterialize();
    else if (a === 'toggle') toggleSnap();
    else if (a === 'pick-display') showDisplayPicker(null);
    else if (a === 'pick-tile') startTilePicker();
    else if (a === 'start-loop-rec') startLoopRecording();
    else if (a === 'stop-loop-rec') stopLoopRecording(true);
    else if (a === 'clear-loop') {
      clearLoopFrames();
      if (cfg.feedMode === 'loop') patchCfg({ feedMode: 'camera' });
      syncFloatingBar();
    }
  });

  window.__THANOS_API__ = {
    snap: startDissolve,
    restore: startMaterialize,
    toggle: toggleSnap,
    pickDisplay: () => startDisplayCapture(null),
    pickTile: startTilePicker,
    startLoop: startLoopRecording,
    stopLoop: () => stopLoopRecording(true),
    clearLoop: clearLoopFrames,
    state: () => persona.mode,
    cfg: () => Object.assign({}, cfg)
  };

  /* ------------------------------------------------------------------ */
  /* Snap sound detection (mic transient detector)                       */
  /* ------------------------------------------------------------------ */

  const SENS = {
    low: { mult: 8.0, min: 0.050 },
    medium: { mult: 5.0, min: 0.028 },
    high: { mult: 3.2, min: 0.016 }
  };

  let au = null;

  function syncSnapDetect() {
    if (cfg.snapDetect && effEnabled() && pipes.size > 0) startSnapDetect();
    else if (au && (!cfg.snapDetect || !effEnabled())) stopSnapDetect();
  }
  // Re-evaluate when pipelines appear/disappear.
  const _sdAdd = pipes.add.bind(pipes);
  pipes.add = (p) => { const r = _sdAdd(p); syncSnapDetect(); return r; };
  const _sdDel = pipes.delete.bind(pipes);
  pipes.delete = (p) => { const r = _sdDel(p); syncSnapDetect(); return r; };

  async function startSnapDetect() {
    if (au || !cfg.snapDetect) return;
    try {
      const stream = await origGUM({
        audio: {
          echoCancellation: false, noiseSuppression: false,
          autoGainControl: false, channelCount: 1
        }
      });
      if (au) { try { stream.getTracks().forEach((t) => t.stop()); } catch (e) {} return; }
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      try { await ctx.resume(); } catch (e) {}
      const src = ctx.createMediaStreamSource(stream);
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      an.smoothingTimeConstant = 0.1;
      src.connect(an);

      // Silent script processor keeps drawing + detection alive even when the
      // tab is hidden (audio callbacks are not timer-throttled).
      const proc = ctx.createScriptProcessor(2048, 1, 1);
      let n = 0;
      proc.onaudioprocess = () => {
        n = (n + 1) % 3;
        if (n === 0) { detectTick(); lastDrawTs = 0; tickDraw(); }
      };
      const mute = ctx.createGain();
      mute.gain.value = 0;
      src.connect(proc);
      proc.connect(mute);
      mute.connect(ctx.destination);

      au = { stream, ctx, an, buf: new Float32Array(1024), hist: [], last: 0 };
    } catch (e) {
      au = null;
    }
  }

  function stopSnapDetect() {
    if (!au) return;
    try { au.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
    try { au.ctx.close(); } catch (e) {}
    au = null;
  }

  function detectTick() {
    if (!au || !cfg.snapDetect || !effEnabled()) return;
    try {
      au.an.getFloatTimeDomainData(au.buf);
      let sum = 0;
      for (let i = 0; i < au.buf.length; i++) { const v = au.buf[i]; sum += v * v; }
      const rms = Math.sqrt(sum / au.buf.length);
      const h = au.hist;
      h.push(rms);
      if (h.length > 12) h.shift();

      const s = SENS[cfg.sensitivity] || SENS.medium;
      const sorted = h.slice().sort((a, b) => a - b);
      const base = sorted[(sorted.length / 2) | 0] || 0.001;
      const now = performance.now();
      if (now - au.last < 1300) return;
      const prev = h.length > 4 ? h[h.length - 5] : 0;
      // Sharp transient: way above baseline + way above 80ms ago.
      if (rms > s.min && rms > base * s.mult && rms > prev * 3 + 0.006) {
        au.last = now;
        // Mic snap vanishes only (restore stays manual per user preference).
        if (persona.mode === 'visible' || persona.mode === 'materializing') startDissolve();
      }
    } catch (e) {}
  }

  // AudioContext autoplay-policy: resume on first user gesture.
  const resumeAllAudio = () => {
    if (au && au.ctx && au.ctx.state === 'suspended') { try { au.ctx.resume(); } catch (e) {} }
    for (const ap of audioPipes) {
      if (ap.ctx && ap.ctx.state === 'suspended') { try { ap.ctx.resume(); } catch (e) {} }
    }
  };
  document.addEventListener('pointerdown', resumeAllAudio, true);
  document.addEventListener('keydown', resumeAllAudio, true);
})();
