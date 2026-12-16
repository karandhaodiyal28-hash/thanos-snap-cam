/* Thanos Snap Cam - popup logic (v1.5.0) */

'use strict';

const $ = (id) => document.getElementById(id);

let tab = null;
let origin = '';
let videoPickPurpose = 'feed'; // 'feed' | 'bg'
let videoPreviewUrl = null;
let selectedTarget = 'auto';
let transformState = { mirrorFlipH: false, mirrorFlipV: false, mirrorRotate: 0 };

/* ---------- helpers ---------- */

function toast(msg, ms = 2200) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._to);
  t._to = setTimeout(() => t.classList.remove('show'), ms);
}

function getCfg() {
  return new Promise((res) => chrome.storage.local.get(null, res));
}

function save(obj) {
  chrome.storage.local.set(obj);
}

function sendCmd(action) {
  if (!tab) return Promise.reject(new Error('no tab'));
  return chrome.tabs.sendMessage(tab.id, { t: 'thanos-cmd', action });
}

/* ---------- status & loop poll ---------- */

const STATUS_MAP = {
  idle:           ['No camera yet', 'st-idle'],
  armed:          ['Armed - camera active', 'st-armed'],
  frozen:         ['Frame FROZEN', 'st-gone'],
  looping:        ['Playing Attentive Loop', 'st-armed'],
  mirroring:      ['Mirroring participant', 'st-armed'],
  'mirror-wait':  ['Waiting for participant', 'st-gone'],
  displaying:     ['Sharing Tab / Screen', 'st-armed'],
  'display-wait': ['Pick a Tab / Screen', 'st-gone'],
  'custom-vid':   ['Playing custom video', 'st-armed'],
  vanishing:      ['Vanishing...', 'st-gone'],
  vanished:       ['You are GONE (dust)', 'st-gone'],
  restoring:      ['Coming back...', 'st-armed'],
  off:            ['Extension off here', 'st-off']
};

function pollStatus() {
  chrome.runtime.sendMessage({ t: 'popup:get-status' }, (r) => {
    if (chrome.runtime.lastError || !r) return;
    const [txt, cls] = STATUS_MAP[r.status] || STATUS_MAP.idle;
    const el = $('status');
    el.textContent = txt;
    el.className = 'status ' + cls;
  });
}

function pollLoopStatus() {
  if (!tab || !tab.id) return;
  chrome.tabs.sendMessage(tab.id, { t: 'thanos-get-loop-status' }, (r) => {
    if (chrome.runtime.lastError || !r || !r.ok) return;
    const st = r.status || {};
    const recBtn = $('btnRecLoop');
    const stopBtn = $('btnStopLoop');
    const hint = $('loopHint');
    if (st.recording) {
      recBtn.classList.add('hidden');
      stopBtn.classList.remove('hidden');
      const sec = ((st.elapsedMs || 0) / 1000).toFixed(1);
      const maxS = ((st.targetMs || 5000) / 1000).toFixed(0);
      hint.textContent = 'Recording loop: ' + sec + 's / ' + maxS + 's (' + (st.frames || 0) + ' frames)';
    } else {
      recBtn.classList.remove('hidden');
      stopBtn.classList.add('hidden');
      if (st.frames > 1) {
        hint.textContent = 'Loop ready (' + st.frames + ' frames) — select "Attentive Loop" above to play';
      } else {
        hint.textContent = 'Record yourself nodding while stepping away';
      }
    }
  });
}

/* ---------- tabs ---------- */

function initTabs() {
  const btns = document.querySelectorAll('.tab');
  const panes = document.querySelectorAll('.tab-pane');
  const activate = (name) => {
    btns.forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    panes.forEach((p) => p.classList.toggle('active', p.dataset.pane === name));
    try { localStorage.setItem('thanos_active_tab', name); } catch (e) {}
  };
  btns.forEach((b) => b.addEventListener('click', () => activate(b.dataset.tab)));
  let saved = 'feed';
  try { saved = localStorage.getItem('thanos_active_tab') || 'feed'; } catch (e) {}
  if (![...btns].some((b) => b.dataset.tab === saved)) saved = 'feed';
  activate(saved);
}

/* ---------- init ---------- */

async function init() {
  initTabs();
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  tab = tabs[0] || null;

  try { origin = tab && tab.url ? new URL(tab.url).origin : ''; } catch (e) { origin = ''; }

  const blocked = !origin || /^(chrome|edge|brave|vivaldi|opera|about|chrome-extension):/.test(origin);
  if (blocked) {
    $('siteOriginHint').textContent = 'Site: N/A on browser pages';
    $('siteRow').style.opacity = '.45';
    $('btnSnap').disabled = true;
    $('btnRestore').disabled = true;
    $('btnFreeze').disabled = true;
  } else {
    $('siteOriginHint').textContent = 'Site: ' + origin;
  }

  const cfg = await getCfg();

  // Header & quick strip
  $('enabled').checked = cfg.enabled !== false;
  $('siteOn').checked = !blocked && !(cfg.sitePrefs && cfg.sitePrefs[origin] && cfg.sitePrefs[origin].enabled === false);
  $('btnFreeze').classList.toggle('on', !!cfg.freezeOn);

  // Feed & loop
  document.querySelectorAll('input[name=feedMode]').forEach((r) => {
    r.checked = (r.value === (cfg.feedMode || 'camera'));
  });
  $('loopDurationSec').value = String(cfg.loopDurationSec !== undefined ? cfg.loopDurationSec : 5);
  $('loopQuality').value = cfg.loopQuality || '480p';
  $('loopPingPong').checked = cfg.loopPingPong !== false;

  selectedTarget = cfg.mirrorTarget || 'auto';
  transformState = {
    mirrorFlipH: !!cfg.mirrorFlipH,
    mirrorFlipV: !!cfg.mirrorFlipV,
    mirrorRotate: ((cfg.mirrorRotate | 0) % 360 + 360) % 360
  };
  refreshTransformButtons();
  refreshMirrorBox(cfg.feedMode || 'camera', selectedTarget);

  // Effects tab
  $('facePrivacy').value = cfg.facePrivacy || 'none';
  $('faceEmoji').value = cfg.faceEmoji || '😎';
  $('faceEmoji').classList.toggle('hidden', $('facePrivacy').value !== 'emoji');
  $('brbMode').value = cfg.brbMode || 'none';
  $('brbText').value = cfg.brbText || 'Reconnecting...';
  $('brbCustomRow').classList.toggle('hidden', $('brbMode').value !== 'custom');

  document.querySelectorAll('input[name=effectMode]').forEach((r) => {
    r.checked = (r.value === (cfg.effectMode || 'dust'));
  });
  $('dissolveMs').value = cfg.dissolveMs || 2400;
  $('dissolveVal').textContent = ((cfg.dissolveMs || 2400) / 1000).toFixed(1) + 's';
  $('particles').value = cfg.particles || 'high';
  $('autoRestoreMin').value = String(cfg.autoRestoreMin || 0);
  $('bgSolid').value = cfg.bgSolid || '#2a1a4a';
  $('bgPreset').value = cfg.bgPreset || 'space';
  document.querySelectorAll('input[name=bgMode]').forEach((r) => {
    r.checked = (r.value === (cfg.bgMode || 'none'));
  });
  refreshPreview(cfg);
  refreshVideoPreview(cfg.customVideoMeta);

  // Lag / Glitch tab
  $('slowVideoOn').checked = !!cfg.slowVideoOn;
  $('audioGlitchOn').checked = !!(cfg.audioGlitchOn || cfg.audioMode === 'glitch');
  $('slowDelayMs').value = cfg.slowDelayMs || 900;
  $('slowDelayVal').textContent = ((cfg.slowDelayMs || 900) / 1000).toFixed(2).replace(/0$/, '') + 's';
  $('slowLevel').value = cfg.slowLevel || 'medium';

  // Mic FX tab
  $('micSilent').checked = !!(cfg.micSilent || cfg.audioMode === 'silent');
  document.querySelectorAll('input[name=voiceEffect]').forEach((r) => {
    r.checked = (r.value === (cfg.voiceEffect || 'none'));
  });
  document.querySelectorAll('input[name=ambientSound]').forEach((r) => {
    r.checked = (r.value === (cfg.ambientSound || 'none'));
  });
  $('ambientVol').value = cfg.ambientVol || 35;
  $('ambientVolVal').textContent = (cfg.ambientVol || 35) + '%';
  $('snapDetect').checked = cfg.snapDetect !== false;
  $('sensitivity').value = cfg.sensitivity || 'medium';

  // Cam & UI tab
  $('camZoom').value = String(cfg.camZoom || 1.0);
  $('camZoomVal').textContent = Number(cfg.camZoom || 1.0).toFixed(1) + '×';
  $('camBrightness').value = cfg.camBrightness || 100;
  $('camBrightVal').textContent = (cfg.camBrightness || 100) + '%';
  $('camContrast').value = cfg.camContrast || 100;
  $('camContVal').textContent = (cfg.camContrast || 100) + '%';
  $('camFilter').value = cfg.camFilter || 'none';
  $('floatingBar').checked = cfg.floatingBar !== false;

  /* ---------- Event Listeners ---------- */

  $('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));
  $('siteOn').addEventListener('change', (e) => {
    if (blocked) return;
    chrome.storage.local.get('sitePrefs', (s) => {
      const sp = s.sitePrefs || {};
      sp[origin] = Object.assign({}, sp[origin], { enabled: e.target.checked });
      save({ sitePrefs: sp });
    });
  });

  $('btnSnap').addEventListener('click', () => {
    sendCmd('snap').catch(() => toast('Open a call page with camera first'));
  });
  $('btnRestore').addEventListener('click', () => {
    sendCmd('restore').catch(() => toast('Open a call page with camera first'));
  });
  $('btnFreeze').addEventListener('click', () => {
    const next = !$('btnFreeze').classList.contains('on');
    $('btnFreeze').classList.toggle('on', next);
    save({ freezeOn: next });
    toast(next ? 'Frame frozen' : 'Frame unfrozen');
  });

  // Feed mode
  document.querySelectorAll('input[name=feedMode]').forEach((r) => {
    r.addEventListener('change', () => {
      if (!r.checked) return;
      save({ feedMode: r.value });
      refreshMirrorBox(r.value, selectedTarget);
      if (r.value === 'display') {
        sendCmd('pick-display').catch(() => toast('Open a call tab first'));
      }
    });
  });
  $('btnPickDisplay').addEventListener('click', () => {
    save({ feedMode: 'display' });
    document.querySelectorAll('input[name=feedMode]').forEach((r) => { r.checked = (r.value === 'display'); });
    refreshMirrorBox('display', selectedTarget);
    sendCmd('pick-display')
      .then(() => window.close())
      .catch(() => toast('Open a call tab with camera first'));
  });
  const triggerTilePick = () => {
    sendCmd('pick-tile')
      .then(() => window.close())
      .catch(() => toast('Open a call tab first'));
  };
  $('btnPickTile').addEventListener('click', triggerTilePick);
  $('btnPickTileSub').addEventListener('click', triggerTilePick);
  $('btnRefreshVideos').addEventListener('click', () => scanPageVideos(true));

  // Loop recorder
  $('loopDurationSec').addEventListener('change', (e) => save({ loopDurationSec: e.target.value | 0 }));
  $('loopQuality').addEventListener('change', (e) => save({ loopQuality: e.target.value }));
  $('loopPingPong').addEventListener('change', (e) => save({ loopPingPong: e.target.checked }));
  $('btnRecLoop').addEventListener('click', () => {
    sendCmd('start-loop-rec')
      .then(() => { pollLoopStatus(); toast('Recording loop...'); })
      .catch(() => toast('Open a call tab with camera first'));
  });
  $('btnStopLoop').addEventListener('click', () => {
    sendCmd('stop-loop-rec')
      .then(() => {
        document.querySelectorAll('input[name=feedMode]').forEach((r) => { r.checked = (r.value === 'loop'); });
        pollLoopStatus();
        toast('Loop saved & playing');
      })
      .catch(() => {});
  });
  $('btnClearLoop').addEventListener('click', () => {
    sendCmd('clear-loop')
      .then(() => {
        document.querySelectorAll('input[name=feedMode]').forEach((r) => { r.checked = (r.value === 'camera'); });
        pollLoopStatus();
        toast('Loop cleared');
      })
      .catch(() => toast('Cleared'));
  });

  // Flip / rotate
  $('btnFlipH').addEventListener('click', () => {
    transformState.mirrorFlipH = !transformState.mirrorFlipH;
    save({ mirrorFlipH: transformState.mirrorFlipH });
    refreshTransformButtons();
  });
  $('btnFlipV').addEventListener('click', () => {
    transformState.mirrorFlipV = !transformState.mirrorFlipV;
    save({ mirrorFlipV: transformState.mirrorFlipV });
    refreshTransformButtons();
  });
  $('btnRotate').addEventListener('click', () => {
    transformState.mirrorRotate = (transformState.mirrorRotate + 90) % 360;
    save({ mirrorRotate: transformState.mirrorRotate });
    refreshTransformButtons();
  });
  $('btnResetTransform').addEventListener('click', () => {
    transformState = { mirrorFlipH: false, mirrorFlipV: false, mirrorRotate: 0 };
    save(transformState);
    refreshTransformButtons();
    toast('Orientation reset');
  });

  // Effects tab
  $('facePrivacy').addEventListener('change', (e) => {
    $('faceEmoji').classList.toggle('hidden', e.target.value !== 'emoji');
    save({ facePrivacy: e.target.value });
  });
  $('faceEmoji').addEventListener('change', (e) => save({ faceEmoji: e.target.value }));
  $('brbMode').addEventListener('change', (e) => {
    $('brbCustomRow').classList.toggle('hidden', e.target.value !== 'custom');
    save({ brbMode: e.target.value });
  });
  $('brbText').addEventListener('input', (e) => save({ brbText: e.target.value }));

  document.querySelectorAll('input[name=effectMode]').forEach((r) => {
    r.addEventListener('change', () => { if (r.checked) save({ effectMode: r.value }); });
  });
  $('dissolveMs').addEventListener('input', (e) => {
    $('dissolveVal').textContent = (e.target.value / 1000).toFixed(1) + 's';
    save({ dissolveMs: e.target.value | 0 });
  });
  $('particles').addEventListener('change', (e) => save({ particles: e.target.value }));
  $('autoRestoreMin').addEventListener('change', (e) => save({ autoRestoreMin: e.target.value | 0 }));

  document.querySelectorAll('input[name=bgMode]').forEach((r) => {
    r.addEventListener('change', () => { if (r.checked) save({ bgMode: r.value }); });
  });
  $('bgPreset').addEventListener('change', (e) => save({ bgPreset: e.target.value, bgMode: 'preset' }));
  $('bgSolid').addEventListener('input', (e) => save({ bgSolid: e.target.value, bgMode: 'solid' }));

  $('btnPick').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', onPickImage);
  $('btnClearCustom').addEventListener('click', () => {
    save({ bgCustom: '' });
    $('customPreview').classList.add('hidden');
    toast('Custom background removed');
  });

  $('btnPickVideoFeed').addEventListener('click', () => {
    videoPickPurpose = 'feed';
    $('videoInput').value = '';
    $('videoInput').click();
  });
  $('btnPickVideoBg').addEventListener('click', () => {
    videoPickPurpose = 'bg';
    $('videoInput').value = '';
    $('videoInput').click();
  });
  $('videoInput').addEventListener('change', onPickVideo);
  $('btnClearVideo').addEventListener('click', () => {
    chrome.storage.local.remove(['customVideoData', 'customVideoMeta'], () => {
      save({ customVideoVersion: 0 });
      refreshVideoPreview(null);
      toast('Custom video removed');
    });
  });

  // Lag / Glitch tab
  $('slowVideoOn').addEventListener('change', (e) => save({ slowVideoOn: e.target.checked }));
  $('audioGlitchOn').addEventListener('change', (e) => save({ audioGlitchOn: e.target.checked }));
  $('slowDelayMs').addEventListener('input', (e) => {
    const ms = e.target.value | 0;
    $('slowDelayVal').textContent = (ms / 1000).toFixed(2).replace(/0$/, '') + 's';
    save({ slowDelayMs: ms });
  });
  $('slowLevel').addEventListener('change', (e) => save({ slowLevel: e.target.value }));

  // Mic FX tab
  $('micSilent').addEventListener('change', (e) => {
    save({ micSilent: e.target.checked });
    toast(e.target.checked ? 'Mic open, 0 audio sent' : 'Mic audio active');
  });
  document.querySelectorAll('input[name=voiceEffect]').forEach((r) => {
    r.addEventListener('change', () => { if (r.checked) save({ voiceEffect: r.value }); });
  });
  document.querySelectorAll('input[name=ambientSound]').forEach((r) => {
    r.addEventListener('change', () => { if (r.checked) save({ ambientSound: r.value }); });
  });
  $('ambientVol').addEventListener('input', (e) => {
    const v = e.target.value | 0;
    $('ambientVolVal').textContent = v + '%';
    save({ ambientVol: v });
  });
  $('snapDetect').addEventListener('change', (e) => save({ snapDetect: e.target.checked }));
  $('sensitivity').addEventListener('change', (e) => save({ sensitivity: e.target.value }));

  // Cam & UI tab
  $('camZoom').addEventListener('input', (e) => {
    const z = parseFloat(e.target.value) || 1;
    $('camZoomVal').textContent = z.toFixed(1) + '×';
    save({ camZoom: z });
  });
  $('camBrightness').addEventListener('input', (e) => {
    const b = e.target.value | 0;
    $('camBrightVal').textContent = b + '%';
    save({ camBrightness: b });
  });
  $('camContrast').addEventListener('input', (e) => {
    const c = e.target.value | 0;
    $('camContVal').textContent = c + '%';
    save({ camContrast: c });
  });
  $('camFilter').addEventListener('change', (e) => save({ camFilter: e.target.value }));
  $('btnResetCam').addEventListener('click', () => {
    $('camZoom').value = '1.0'; $('camZoomVal').textContent = '1.0×';
    $('camBrightness').value = '100'; $('camBrightVal').textContent = '100%';
    $('camContrast').value = '100'; $('camContVal').textContent = '100%';
    $('camFilter').value = 'none';
    save({ camZoom: 1.0, camBrightness: 100, camContrast: 100, camFilter: 'none' });
    toast('Camera adjustments reset');
  });
  $('floatingBar').addEventListener('change', (e) => save({ floatingBar: e.target.checked }));

  $('btnTest').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('test.html') });
    window.close();
  });
  $('btnFeedback').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('feedback.html') });
    window.close();
  });

  pollStatus();
  pollLoopStatus();
  setInterval(() => { pollStatus(); pollLoopStatus(); }, 700);
}

/* ---------- custom image ---------- */

function onPickImage(e) {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 1280 / img.width);
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      const data = c.toDataURL('image/jpeg', 0.86);
      save({ bgCustom: data, bgMode: 'custom' });
      refreshPreview({ bgCustom: data });
      toast('Background saved');
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(f);
}

function refreshPreview(cfg) {
  if (cfg && cfg.bgCustom) {
    $('previewImg').src = cfg.bgCustom;
    $('customPreview').classList.remove('hidden');
  } else {
    $('customPreview').classList.add('hidden');
  }
}

/* ---------- orientation controls ---------- */

function refreshTransformButtons() {
  $('btnFlipH').classList.toggle('on', !!transformState.mirrorFlipH);
  $('btnFlipV').classList.toggle('on', !!transformState.mirrorFlipV);
  const rotBtn = $('btnRotate');
  rotBtn.textContent = '↻ ' + transformState.mirrorRotate + '°';
  rotBtn.classList.toggle('on', transformState.mirrorRotate !== 0);
}

/* ---------- mirror participant grid scanner ---------- */

function refreshMirrorBox(feedMode, savedTarget) {
  if (savedTarget) selectedTarget = savedTarget;
  const box = $('mirrorBox');
  if (feedMode === 'mirror') {
    box.classList.remove('hidden');
    scanPageVideos(false, selectedTarget);
  } else {
    box.classList.add('hidden');
  }
}

function renderVideoGrid(remoteList) {
  const grid = $('videoGrid');
  grid.innerHTML = '';

  const makeCard = (id, title, resTxt, badgeTxt, badgeCls, thumbData) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'vcard' + (selectedTarget === id ? ' active' : '');

    const th = document.createElement('div');
    th.className = 'vthumb';
    if (thumbData) {
      const im = document.createElement('img');
      im.src = thumbData;
      im.alt = '';
      th.appendChild(im);
    } else {
      th.textContent = id === 'auto' ? 'AUTO (Host / Largest)' : 'No preview';
    }

    const nm = document.createElement('div');
    nm.className = 'vname';
    nm.textContent = title;

    const mt = document.createElement('div');
    mt.className = 'vmeta';
    const rs = document.createElement('span');
    rs.textContent = resTxt;
    mt.appendChild(rs);
    if (badgeTxt) {
      const bg = document.createElement('span');
      bg.className = 'vbadge ' + (badgeCls || '');
      bg.textContent = badgeTxt;
      mt.appendChild(bg);
    }

    card.appendChild(th);
    card.appendChild(nm);
    card.appendChild(mt);
    card.addEventListener('click', () => {
      selectedTarget = id;
      save({ feedMode: 'mirror', mirrorTarget: id });
      renderVideoGrid(remoteList);
      toast('Selected: ' + title);
    });
    return card;
  };

  grid.appendChild(makeCard('auto', 'Auto (Host / Largest)', 'Smart', 'AUTO', 'live', ''));
  remoteList.forEach((v) => {
    const res = v.vw && v.vh ? (v.vw + '×' + v.vh) : 'active';
    const badge = v.isScreen ? 'SCREEN' : (v.kind === 'canvas' ? 'CANVAS' : (v.playing ? 'LIVE' : 'PAUSED'));
    const bCls = v.isScreen ? 'scr' : (v.playing ? 'live' : '');
    grid.appendChild(makeCard(v.id, v.title || v.label, res, badge, bCls, v.thumb));
  });
}

function scanPageVideos(showToast, savedTarget) {
  if (savedTarget) selectedTarget = savedTarget;
  if (!tab || !tab.id) {
    renderVideoGrid([]);
    return;
  }
  chrome.tabs.sendMessage(tab.id, { t: 'thanos-get-videos' }, (r) => {
    if (chrome.runtime.lastError || !r || !r.ok) {
      renderVideoGrid([]);
      $('mirrorHint').textContent = 'Reload the call page to scan participants';
      return;
    }
    const remote = (r.videos || []).filter((v) => !v.isSelf && v.ready);
    renderVideoGrid(remote);
    $('mirrorHint').textContent = remote.length
      ? (remote.length + ' participant / screen feed' + (remote.length > 1 ? 's' : '') + ' found — click one to mirror')
      : 'No remote feed detected yet (try "Click Tile" or "Pick Tab / Screen")';
    if (showToast) toast(remote.length ? ('Found ' + remote.length + ' feed(s)') : 'No remote feed found yet');
  });
}

/* ---------- custom video ---------- */

const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

function onPickVideo(e) {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  if (f.size > MAX_VIDEO_BYTES) {
    toast('Video too large (max 50 MB)', 3000);
    return;
  }

  const probeUrl = URL.createObjectURL(f);
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'metadata';

  const cleanupProbe = () => { try { URL.revokeObjectURL(probeUrl); } catch (err) {} };

  v.onerror = () => {
    cleanupProbe();
    toast('Unsupported video format', 2800);
  };

  v.onloadedmetadata = () => {
    const dur = isFinite(v.duration) ? Math.round(v.duration) : 0;
    const vw = v.videoWidth || 0;
    const vh = v.videoHeight || 0;
    cleanupProbe();

    if (!vw || !vh) {
      toast('Video has no video track', 2800);
      return;
    }

    toast('Saving video...', 4000);
    const reader = new FileReader();
    reader.onload = () => {
      const ver = Date.now();
      const meta = {
        name: f.name,
        type: f.type || 'video/mp4',
        size: f.size,
        duration: dur,
        width: vw,
        height: vh,
        version: ver
      };
      const next = {
        customVideoData: reader.result,
        customVideoMeta: meta,
        customVideoVersion: ver
      };
      if (videoPickPurpose === 'feed') {
        next.feedMode = 'custom-video';
        document.querySelectorAll('input[name=feedMode]').forEach((r) => {
          r.checked = (r.value === 'custom-video');
        });
        refreshMirrorBox('custom-video', selectedTarget);
      } else {
        next.bgMode = 'custom-video';
        document.querySelectorAll('input[name=bgMode]').forEach((r) => {
          r.checked = (r.value === 'custom-video');
        });
      }
      chrome.storage.local.set(next, () => {
        if (chrome.runtime.lastError) {
          toast('Failed to save video: ' + chrome.runtime.lastError.message, 3200);
          return;
        }
        refreshVideoPreview(meta);
        toast('Video saved');
      });
    };
    reader.onerror = () => toast('Failed to read video file', 2800);
    reader.readAsDataURL(f);
  };

  v.src = probeUrl;
}

function refreshVideoPreview(meta) {
  const box = $('videoPreview');
  const vid = $('previewVideo');
  if (videoPreviewUrl) {
    try { URL.revokeObjectURL(videoPreviewUrl); } catch (e) {}
    videoPreviewUrl = null;
  }
  if (!meta) {
    vid.removeAttribute('src');
    vid.load();
    box.classList.add('hidden');
    return;
  }
  $('videoName').textContent = meta.name || 'Custom video';
  const mb = ((meta.size || 0) / (1024 * 1024)).toFixed(1) + ' MB';
  const dur = meta.duration ? (meta.duration + 's · ') : '';
  $('videoMeta').textContent = dur + mb;
  box.classList.remove('hidden');

  chrome.storage.local.get('customVideoData', async (s) => {
    if (!s || !s.customVideoData) return;
    try {
      const res = await fetch(s.customVideoData);
      const blob = await res.blob();
      videoPreviewUrl = URL.createObjectURL(blob);
      vid.src = videoPreviewUrl;
      vid.play().catch(() => {});
    } catch (e) {}
  });
}

init();
