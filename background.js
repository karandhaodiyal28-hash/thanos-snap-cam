/* Thanos Snap Cam - background service worker
   Tracks per-tab effect status for the badge + popup, relays keyboard command. */

'use strict';

const tabStatus = new Map();

const DEFAULTS = {
  enabled: true,
  sitePrefs: {},
  feedMode: 'camera',      // camera | mirror | display | custom-video
  mirrorTarget: 'auto',    // auto | v1 | v2 ...
  mirrorFlipH: false,      // horizontal mirror flip
  mirrorFlipV: false,      // vertical upside-down flip
  mirrorRotate: 0,         // 0 | 90 | 180 | 270
  slowVideoOn: false,      // slow-internet / glitch video lag effect
  audioMode: 'normal',     // normal | silent | glitch
  slowDelayMs: 900,        // 150..2500 ms simulated ping/lag delay
  slowLevel: 'medium',     // low | medium | high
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

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(null, (s) => {
    const up = {};
    for (const k in DEFAULTS) {
      if (s[k] === undefined) up[k] = DEFAULTS[k];
    }
    if (Object.keys(up).length) chrome.storage.local.set(up);
  });
  try { chrome.action.setBadgeBackgroundColor({ color: '#6d28d9' }); } catch (e) {}
  try { chrome.action.setBadgeTextColor({ color: '#ffffff' }); } catch (e) {}
});

function updateBadge(tabId, status) {
  if (tabId == null) return;
  let txt = '';
  if (status === 'vanished') txt = 'GONE';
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
  if (command !== 'toggle-snap') return;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tabs[0]) {
      await chrome.tabs.sendMessage(tabs[0].id, { t: 'thanos-cmd', action: 'toggle' });
    }
  } catch (e) { /* no receiver on this tab */ }
});

chrome.tabs.onRemoved.addListener((tid) => {
  tabStatus.delete(tid);
});
