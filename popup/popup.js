/* Thanos Snap Cam - popup logic */

'use strict';

const $ = (id) => document.getElementById(id);

let tab = null;
let origin = '';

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
  idle:     ['No camera yet', 'st-idle'],
  armed:    ['Armed - camera active', 'st-armed'],
  vanishing:['Vanishing...', 'st-gone'],
  vanished: ['You are GONE (dust)', 'st-gone'],
  restoring:['Coming back...', 'st-armed'],
  off:      ['Extension off here', 'st-off']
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

  document.querySelectorAll('input[name=effectMode]').forEach((r) => {
    r.checked = (r.value === (cfg.effectMode || 'dust'));
  });
  document.querySelectorAll('input[name=bgMode]').forEach((r) => {
    r.checked = (r.value === (cfg.bgMode || 'none'));
  });
  refreshPreview(cfg);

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

init();
