/* Thanos Snap Cam - background service worker
   Tracks per-tab effect status for the badge + popup, relays keyboard command. */

'use strict';

const tabStatus = new Map();

const UNINSTALL_FEEDBACK_URL = 'https://karandhaodiyal28-hash.github.io/thanos-snap-cam/feedback.html';

const DEFAULTS = {
  enabled: true,
  sitePrefs: {},
  feedMode: 'camera',      // camera | mirror | display | custom-video | loop
  mirrorTarget: 'auto',    // auto | v1 | v2 ...
  mirrorFlipH: false,      // horizontal mirror flip
  mirrorFlipV: false,      // vertical upside-down flip
  mirrorRotate: 0,         // 0 | 90 | 180 | 270
  freezeOn: false,         // instant freeze frame
  loopDurationSec: 5,      // 0 = Auto (manual stop up to 20s) | 3 | 5 | 8 | 10 | 15
  loopQuality: '480p',     // 480p | 720p
  loopPingPong: true,      // seamless forward+reverse loop
  slowVideoOn: false,      // slow-internet / glitch video lag effect
  audioGlitchOn: false,    // slow-internet / high-ping voice glitch
  micSilent: false,        // zero-noise open mic (0 audio sent)
  voiceEffect: 'none',     // none | deep | high | robot | echo
  ambientSound: 'none',    // none | typing | rain | fan
  ambientVol: 35,          // 10..100
  slowDelayMs: 900,        // 150..2500 ms simulated ping/lag delay
  slowLevel: 'medium',     // low | medium | high
  facePrivacy: 'none',     // none | blur | pixel | emoji
  faceEmoji: '😎',
  brbMode: 'none',         // none | reconnect | lowbw | custom
  brbText: 'Reconnecting...',
  camZoom: 1.0,            // 1.0..2.2
  camBrightness: 100,      // 60..150
  camContrast: 100,        // 70..140
  camFilter: 'none',       // none | bw | cinema | warm
  floatingBar: true,       // show quick floating pill on call pages
  snapDetect: true,
  sensitivity: 'medium',
  bgMode: 'none',          // none | blur | preset | solid | custom | custom-video
  bgPreset: 'space',       // space | aurora | beach
  bgSolid: '#2a1a4a',
  bgCustom: '',            // dataURL
  customVideoVersion: 0,   // bumped whenever customVideoData changes
  effectMode: 'dust',      // dust | fade
  dissolveMs: 2400,
  particles: 'high',       // low | medium | high
  autoRestoreMin: 0,       // 0 = off, 1 | 2 | 5
  fps: 30
};

function setupUninstallUrl() {
  try {
    if (chrome.runtime && chrome.runtime.setUninstallURL) {
      chrome.runtime.setUninstallURL(UNINSTALL_FEEDBACK_URL);
    }
  } catch (e) {}
}
setupUninstallUrl();

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(null, (s) => {
    const up = {};
    for (const k in DEFAULTS) {
      if (s[k] === undefined) up[k] = DEFAULTS[k];
    }
    if (s.audioMode === 'silent' && s.micSilent === undefined) up.micSilent = true;
    if (s.audioMode === 'glitch' && s.audioGlitchOn === undefined) up.audioGlitchOn = true;
    if (Object.keys(up).length) chrome.storage.local.set(up);
  });
  setupUninstallUrl();
  try { chrome.action.setBadgeBackgroundColor({ color: '#6d28d9' }); } catch (e) {}
  try { chrome.action.setBadgeTextColor({ color: '#ffffff' }); } catch (e) {}
});

function updateBadge(tabId, status) {
  if (tabId == null) return;
  let txt = '';
  if (status === 'vanished') txt = 'GONE';
  else if (status === 'frozen') txt = 'FRZ';
  else if (status === 'looping') txt = 'LOOP';
  else if (status === 'mirroring' || status === 'mirror-wait') txt = 'MIR';
  else if (status === 'displaying' || status === 'display-wait') txt = 'TAB';
  else if (status === 'custom-vid') txt = 'VID';
  else if (status === 'armed' || status === 'vanishing' || status === 'restoring') txt = 'ON';
  try { chrome.action.setBadgeText({ tabId, text: txt }); } catch (e) {}
}

chrome.runtime.onMessage.addListener((m, sender, resp) => {
  if (!m || typeof m !== 'object') return;

  if (m.t === 'thanos-status') {
    const tid = sender && sender.tab && sender.tab.id;
    if (tid != null) {
      tabStatus.set(tid, m.status);
      updateBadge(tid, m.status);
    }
    return;
  }

  if (m.t === 'popup:get-status') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      resp({
        status: (tab && tabStatus.get(tab.id)) || 'idle',
        url: tab ? (tab.url || '') : ''
      });
    });
    return true;
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'toggle-snap') {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs[0]) await chrome.tabs.sendMessage(tabs[0].id, { t: 'thanos-cmd', action: 'toggle' });
    } catch (e) {}
  } else if (command === 'toggle-freeze') {
    chrome.storage.local.get('freezeOn', (s) => chrome.storage.local.set({ freezeOn: !s.freezeOn }));
  } else if (command === 'toggle-silent') {
    chrome.storage.local.get('micSilent', (s) => chrome.storage.local.set({ micSilent: !s.micSilent }));
  } else if (command === 'toggle-slow') {
    chrome.storage.local.get(['slowVideoOn', 'audioGlitchOn'], (s) => {
      const next = !(s.slowVideoOn || s.audioGlitchOn);
      chrome.storage.local.set({ slowVideoOn: next, audioGlitchOn: next });
    });
  }
});

chrome.tabs.onRemoved.addListener((tid) => {
  tabStatus.delete(tid);
});
