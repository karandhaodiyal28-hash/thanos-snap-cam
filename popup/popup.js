/* Thanos Snap Cam - popup logic */

'use strict';

const $ = (id) => document.getElementById(id);

let tab = null;
let origin = '';
let videoPickPurpose = 'feed'; // 'feed' | 'bg'
let videoPreviewUrl = null;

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

/* ---------- status ---------- */

const STATUS_MAP = {
  idle:           ['No camera yet', 'st-idle'],
  armed:          ['Armed - camera active', 'st-armed'],
  mirroring:      ['Mirroring host video', 'st-armed'],
  'mirror-wait':  ['Waiting for host video', 'st-gone'],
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

/* ---------- init ---------- */

async function init() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  tab = tabs[0] || null;

  try { origin = tab && tab.url ? new URL(tab.url).origin : ''; } catch (e) { origin = ''; }

  const blocked = !origin || /^(chrome|edge|brave|vivaldi|opera|about|chrome-extension):/.test(origin);
  if (blocked) {
    $('siteOrigin').textContent = 'N/A on browser pages';
    $('siteRow').style.opacity = '.45';
    $('btnSnap').disabled = true;
    $('btnRestore').disabled = true;
  } else {
    $('siteOrigin').textContent = origin;
  }

  const cfg = await getCfg();

  // bind
  $('enabled').checked = cfg.enabled !== false;
  $('siteOn').checked = !blocked && !(cfg.sitePrefs && cfg.sitePrefs[origin] && cfg.sitePrefs[origin].enabled === false);
  $('snapDetect').checked = cfg.snapDetect !== false;
  $('sensitivity').value = cfg.sensitivity || 'medium';
  $('dissolveMs').value = cfg.dissolveMs || 2400;
  $('dissolveVal').textContent = ((cfg.dissolveMs || 2400) / 1000).toFixed(1) + 's';
  $('particles').value = cfg.particles || 'high';
  $('autoRestoreMin').value = String(cfg.autoRestoreMin || 0);
  $('bgSolid').value = cfg.bgSolid || '#2a1a4a';
  $('bgPreset').value = cfg.bgPreset || 'space';

  document.querySelectorAll('input[name=feedMode]').forEach((r) => {
    r.checked = (r.value === (cfg.feedMode || 'camera'));
  });
  document.querySelectorAll('input[name=effectMode]').forEach((r) => {
    r.checked = (r.value === (cfg.effectMode || 'dust'));
  });
  document.querySelectorAll('input[name=bgMode]').forEach((r) => {
    r.checked = (r.value === (cfg.bgMode || 'none'));
  });
  refreshMirrorBox(cfg.feedMode || 'camera', cfg.mirrorTarget || 'auto');
  refreshPreview(cfg);
  refreshVideoPreview(cfg.customVideoMeta);

  // events
  $('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));
  $('siteOn').addEventListener('change', (e) => {
    if (blocked) return;
    chrome.storage.local.get('sitePrefs', (s) => {
      const sp = s.sitePrefs || {};
      sp[origin] = Object.assign({}, sp[origin], { enabled: e.target.checked });
      save({ sitePrefs: sp });
    });
  });

  $('snapDetect').addEventListener('change', (e) => save({ snapDetect: e.target.checked }));
  $('sensitivity').addEventListener('change', (e) => save({ sensitivity: e.target.value }));
  $('dissolveMs').addEventListener('input', (e) => {
    $('dissolveVal').textContent = (e.target.value / 1000).toFixed(1) + 's';
    save({ dissolveMs: e.target.value | 0 });
  });
  $('particles').addEventListener('change', (e) => save({ particles: e.target.value }));
  $('autoRestoreMin').addEventListener('change', (e) => save({ autoRestoreMin: e.target.value | 0 }));

  document.querySelectorAll('input[name=feedMode]').forEach((r) => {
    r.addEventListener('change', () => {
      if (!r.checked) return;
      save({ feedMode: r.value });
      refreshMirrorBox(r.value, $('mirrorTarget').value || 'auto');
      if (r.value === 'display') {
        sendCmd('pick-display').catch(() => toast('Open a call tab first'));
      }
    });
  });
  $('btnPickDisplay').addEventListener('click', () => {
    save({ feedMode: 'display' });
    document.querySelectorAll('input[name=feedMode]').forEach((r) => {
      r.checked = (r.value === 'display');
    });
    refreshMirrorBox('display', 'auto');
    sendCmd('pick-display')
      .then(() => window.close())
      .catch(() => toast('Open a call tab with camera first'));
  });
  $('mirrorTarget').addEventListener('change', (e) => {
    save({ mirrorTarget: e.target.value, feedMode: 'mirror' });
  });
  $('btnRefreshVideos').addEventListener('click', () => scanPageVideos(true));

  document.querySelectorAll('input[name=effectMode]').forEach((r) => {
    r.addEventListener('change', () => { if (r.checked) save({ effectMode: r.value }); });
  });
  document.querySelectorAll('input[name=bgMode]').forEach((r) => {
    r.addEventListener('change', () => { if (r.checked) save({ bgMode: r.value }); });
  });
  $('bgPreset').addEventListener('change', (e) => save({ bgPreset: e.target.value, bgMode: 'preset' }));
  $('bgSolid').addEventListener('input', (e) => save({ bgSolid: e.target.value, bgMode: 'solid' }));

  $('btnSnap').addEventListener('click', () => {
    sendCmd('snap').catch(() => toast('Open a call page with camera first'));
  });
  $('btnRestore').addEventListener('click', () => {
    sendCmd('restore').catch(() => toast('Open a call page with camera first'));
  });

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

  $('btnTest').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('test.html') });
    window.close();
  });

  pollStatus();
  setInterval(pollStatus, 800);
}

/* ---------- custom image ---------- */

function onPickImage(e) {
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      // Downscale to max 1280px wide for compact storage.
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

/* ---------- mirror host video scanner ---------- */

function refreshMirrorBox(feedMode, savedTarget) {
  const box = $('mirrorBox');
  if (feedMode === 'mirror') {
    box.classList.remove('hidden');
    scanPageVideos(false, savedTarget);
  } else {
    box.classList.add('hidden');
  }
}

function scanPageVideos(showToast, savedTarget) {
  const sel = $('mirrorTarget');
  const prevVal = savedTarget || sel.value || 'auto';
  if (!tab || !tab.id) return;
  chrome.tabs.sendMessage(tab.id, { t: 'thanos-get-videos' }, (r) => {
    if (chrome.runtime.lastError || !r || !r.ok) {
      $('mirrorHint').textContent = 'Reload the call page to detect host videos';
      return;
    }
    const remote = (r.videos || []).filter((v) => !v.isSelf && v.ready);
    sel.innerHTML = '<option value="auto">Auto (largest / host)</option>';
    remote.forEach((v) => {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = v.label;
      sel.appendChild(opt);
    });
    if ([...sel.options].some((o) => o.value === prevVal)) sel.value = prevVal;
    else sel.value = 'auto';

    $('mirrorHint').textContent = remote.length
      ? (remote.length + ' host/remote video' + (remote.length > 1 ? 's' : '') + ' detected')
      : 'No host video active yet (shows dark screen, never your face)';
    if (showToast) toast(remote.length ? ('Found ' + remote.length + ' video(s)') : 'No host video found yet');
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
        refreshMirrorBox('custom-video', 'auto');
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
