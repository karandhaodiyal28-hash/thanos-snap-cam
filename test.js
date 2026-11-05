/* Thanos Snap Cam - test page controller.
   Acts as the bridge on this extension page: pushes stored config into the
   engine (same events the content-script bridge uses) and drives the demo UI. */

'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const video = $('video');

  /* ---------- config bridge (mimic content/bridge.js) ---------- */
  function pushCfg() {
    chrome.storage.local.get(null, (s) => {
      window.dispatchEvent(new CustomEvent('thanos-cfg', {
        detail: Object.assign({}, s, { frameUrl: chrome.runtime.getURL('frame/frame.html') })
      }));
    });
  }
  chrome.storage.onChanged.addListener(pushCfg);
  pushCfg();
  setTimeout(pushCfg, 300); // engine announces readiness with retries

  /* ---------- UI ---------- */
  let stream = null;

  $('start').addEventListener('click', async () => {
    $('start').disabled = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      video.srcObject = stream;
      $('snap').disabled = false;
      $('restore').disabled = false;
      setStat('Camera on - armed', 'on');
    } catch (e) {
      $('start').disabled = false;
      setStat('Camera denied: ' + e.name, '');
    }
  });

  $('snap').addEventListener('click', () => window.__THANOS_API__ && window.__THANOS_API__.snap());
  $('restore').addEventListener('click', () => window.__THANOS_API__ && window.__THANOS_API__.restore());

  function setStat(txt, cls) {
    const el = $('status');
    el.textContent = txt;
    el.className = cls || '';
  }

  // Engine status -> UI
  const MAP = {
    armed: ['Camera on - armed', 'on'],
    vanishing: ['Vanishing...', 'gone'],
    vanished: ['You are GONE (dust)', 'gone'],
    restoring: ['Coming back...', 'on'],
    off: ['Effect off', '']
  };
  window.addEventListener('thanos-status', (e) => {
    const m = MAP[e.detail];
    if (m) setStat(m[0], m[1]);
    if (e.detail === 'vanishing') {
      const f = $('flash');
      f.classList.add('on');
      setTimeout(() => f.classList.remove('on'), 1200);
    }
  });

  // Mic level meter (raw, independent of the engine's detector).
  let meterRaf = 0;
  function startMeter() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      const src = ctx.createMediaStreamSource(stream);
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      src.connect(an);
      const buf = new Float32Array(1024);
      const tick = () => {
        an.getFloatTimeDomainData(buf);
        let s = 0;
        for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
        const rms = Math.sqrt(s / buf.length);
        $('micbar').style.width = Math.min(100, rms * 600) + '%';
        meterRaf = requestAnimationFrame(tick);
      };
      tick();
    } catch (e) { /* meter is cosmetic */ }
  }
  const _start = $('start');
  _start.addEventListener('click', () => setTimeout(startMeter, 400));
})();
