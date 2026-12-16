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
  window.addEventListener('thanos-picked-target', (e) => {
    const d = e && e.detail;
    if (!d || (!d.targetId && !d.feedMode)) return;
    const up = { feedMode: d.feedMode || 'mirror' };
    if (d.targetId) up.mirrorTarget = d.targetId;
    chrome.storage.local.set(up);
  });
  window.addEventListener('thanos-patch-cfg', (e) => {
    const d = e && e.detail;
    if (d && typeof d === 'object') chrome.storage.local.set(d);
  });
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
    frozen: ['Frame FROZEN', 'gone'],
    looping: ['Playing Attentive Loop', 'on'],
    mirroring: ['Mirroring host video', 'on'],
    'mirror-wait': ['Waiting for host video', 'gone'],
    displaying: ['Sharing Tab / Screen', 'on'],
    'display-wait': ['Pick a Tab / Screen', 'gone'],
    'custom-vid': ['Playing custom video', 'on'],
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
        const pct = Math.min(100, rms * 600) + '%';
        $('micbar').style.width = pct;
        meterRaf = requestAnimationFrame(tick);
      };
      tick();
    } catch (e) { /* meter is cosmetic */ }
  }
  const _start = $('start');
  _start.addEventListener('click', () => setTimeout(startMeter, 400));

  $('pickTile').addEventListener('click', () => {
    if (window.__THANOS_API__ && window.__THANOS_API__.pickTile) {
      window.__THANOS_API__.pickTile();
    }
  });
  $('pickTab').addEventListener('click', () => {
    chrome.storage.local.set({ feedMode: 'display' }, () => {
      if (window.__THANOS_API__ && window.__THANOS_API__.pickDisplay) {
        window.__THANOS_API__.pickDisplay();
      }
    });
  });
  $('flipH').addEventListener('click', () => {
    chrome.storage.local.get('mirrorFlipH', (s) => {
      chrome.storage.local.set({ mirrorFlipH: !s.mirrorFlipH });
    });
  });
  $('flipV').addEventListener('click', () => {
    chrome.storage.local.get('mirrorFlipV', (s) => {
      chrome.storage.local.set({ mirrorFlipV: !s.mirrorFlipV });
    });
  });
  $('slowVid').addEventListener('click', () => {
    chrome.storage.local.get('slowVideoOn', (s) => {
      const next = !s.slowVideoOn;
      chrome.storage.local.set({ slowVideoOn: next });
      $('slowVid').textContent = next ? 'Slow Internet Video: ON' : 'Slow Internet Video';
    });
  });
  $('micSilent').addEventListener('click', () => {
    chrome.storage.local.get('micSilent', (s) => {
      const next = !s.micSilent;
      chrome.storage.local.set({ micSilent: next });
      $('micSilent').textContent = next ? 'Zero-Noise Silent: ON' : 'Zero-Noise Silent Mic';
    });
  });
  $('micGlitch').addEventListener('click', () => {
    chrome.storage.local.get('audioGlitchOn', (s) => {
      const next = !s.audioGlitchOn;
      chrome.storage.local.set({ audioGlitchOn: next });
      $('micGlitch').textContent = next ? 'Slow Internet Voice: ON' : 'Slow Internet Voice';
    });
  });
  $('freezeBtn').addEventListener('click', () => {
    chrome.storage.local.get('freezeOn', (s) => {
      const next = !s.freezeOn;
      chrome.storage.local.set({ freezeOn: next });
      $('freezeBtn').textContent = next ? 'Freeze: ON' : '❄ Freeze';
    });
  });
  $('recLoopBtn').addEventListener('click', () => {
    if (window.__THANOS_API__ && window.__THANOS_API__.startLoop) {
      window.__THANOS_API__.startLoop();
    }
  });
  $('faceBlurBtn').addEventListener('click', () => {
    chrome.storage.local.get('facePrivacy', (s) => {
      const next = s.facePrivacy === 'blur' ? 'none' : 'blur';
      chrome.storage.local.set({ facePrivacy: next });
      $('faceBlurBtn').textContent = next === 'blur' ? 'Face Blur: ON' : '🎭 Face Blur';
    });
  });
  $('brbBtn').addEventListener('click', () => {
    chrome.storage.local.get('brbMode', (s) => {
      const next = s.brbMode === 'reconnect' ? 'none' : 'reconnect';
      chrome.storage.local.set({ brbMode: next });
      $('brbBtn').textContent = next === 'reconnect' ? 'BRB: ON' : 'BRB Overlay';
    });
  });
  $('voiceDeepBtn').addEventListener('click', () => {
    chrome.storage.local.get('voiceEffect', (s) => {
      const next = s.voiceEffect === 'deep' ? 'none' : 'deep';
      chrome.storage.local.set({ voiceEffect: next });
      $('voiceDeepBtn').textContent = next === 'deep' ? 'Deep Voice: ON' : 'Deep Voice';
    });
  });
  $('ambTypeBtn').addEventListener('click', () => {
    chrome.storage.local.get('ambientSound', (s) => {
      const next = s.ambientSound === 'typing' ? 'none' : 'typing';
      chrome.storage.local.set({ ambientSound: next });
      $('ambTypeBtn').textContent = next === 'typing' ? 'Typing Ambient: ON' : 'Typing Ambient';
    });
  });

  /* ---------- simulated host video (for testing Mirror mode) ---------- */
  let hostTimer = 0;
  let hostStream = null;
  $('simHost').addEventListener('click', () => {
    const hostBox = $('hostBox');
    const grid = $('grid');
    const hv = $('hostVideo');
    if (hostTimer) {
      clearInterval(hostTimer);
      hostTimer = 0;
      if (hostStream) { hostStream.getTracks().forEach((t) => t.stop()); hostStream = null; }
      hv.srcObject = null;
      hostBox.classList.add('hidden');
      grid.classList.remove('with-host');
      $('simHost').textContent = 'Simulate host video';
      return;
    }
    const c = document.createElement('canvas');
    c.width = 640; c.height = 360;
    const ctx = c.getContext('2d');
    let t0 = performance.now();
    const drawHost = () => {
      const t = (performance.now() - t0) / 1000;
      const g = ctx.createLinearGradient(0, 0, 640, 360);
      g.addColorStop(0, '#1e1b4b');
      g.addColorStop(1, '#4c1d95');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 640, 360);

      // Animated moving circle + avatar silhouette
      const cx = 320 + Math.sin(t * 1.4) * 90;
      const cy = 165 + Math.cos(t * 1.1) * 15;
      ctx.fillStyle = '#f5b942';
      ctx.beginPath();
      ctx.arc(cx, cy - 32, 34, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx, cy + 58, 56, Math.PI, 0);
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 20px Segoe UI, sans-serif';
      ctx.fillText('SIMULATED HOST VIDEO', 20, 36);
      ctx.font = '14px monospace';
      ctx.fillStyle = '#c4b5fd';
      ctx.fillText('Live time: ' + t.toFixed(1) + 's', 20, 62);
    };
    drawHost();
    hostTimer = setInterval(drawHost, 33);
    hostStream = c.captureStream(30);
    hv.srcObject = hostStream;
    hv.play().catch(() => {});
    hostBox.classList.remove('hidden');
    grid.classList.add('with-host');
    $('simHost').textContent = 'Stop host simulation';
  });
})();
