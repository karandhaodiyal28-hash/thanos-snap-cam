/* Thanos Snap Cam - segmentation engine (runs inside the extension iframe).
   Receives camera frames as transferable ImageBitmaps from the page world,
   runs MediaPipe Selfie Segmentation fully locally, and returns a cleaned
   person mask as a transferable ImageBitmap.

   Bitmap ownership:
   - handler closes a stale, never-sent bitmap before replacing it
   - pump() closes the previously sent bitmap only after the next send starts
   - inFlight marks the bitmap currently being consumed by the model */

'use strict';

(() => {
  const MC = document.getElementById('maskc');
  const MX = MC.getContext('2d', { willReadFrequently: true });

  let seg = null;
  let busy = false;
  let latest = null;    // newest bitmap waiting to be sent
  let lastSent = null;  // bitmap of the last completed send (owned here)
  let inFlight = null;  // bitmap currently inside seg.send
  let inited = false;

  const closeBmp = (b) => { if (b) { try { b.close(); } catch (e) {} } };

  function post(msg, transfer) {
    msg.ch = 'thanos';
    try { parent.postMessage(msg, '*', transfer || []); } catch (e) {}
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || typeof d !== 'object' || d.ch !== 'thanos') return;
    if (d.t === 'init') init();
    else if (d.t === 'frame') {
      if (latest && latest !== inFlight && latest !== lastSent) closeBmp(latest);
      latest = d.bmp;
      pump();
    } else if (d.t === 'get-custom-video') {
      sendCustomVideo(d.version);
    } else if (d.t === 'custom-video-fallback') {
      setFallbackPlayback(!!d.on);
    }
  });

  function init() {
    if (inited) return;
    inited = true;
    try {
      seg = new SelfieSegmentation({
        locateFile: (f) => chrome.runtime.getURL('libs/selfie_segmentation/' + f)
      });
      seg.setOptions({ modelSelection: 1, selfieMode: false });
      seg.onResults(onResults);
      post({ t: 'ready' });
      pump();
    } catch (e) {
      seg = null;
      post({ t: 'err', msg: String(e && e.message || e) });
    }
  }

  async function pump() {
    if (!seg || busy || !latest || latest === lastSent) return;
    busy = true;
    const cur = latest;
    inFlight = cur;
    try {
      await seg.send({ image: cur });
    } catch (e) {
      // transient wasm hiccup: drop this frame
    }
    inFlight = null;
    busy = false;
    if (lastSent && lastSent !== cur) closeBmp(lastSent);
    lastSent = cur;
    setTimeout(pump, 4);
  }

  function onResults(res) {
    if (!res || !res.segmentationMask) return;
    try {
      MX.save();
      MX.filter = 'grayscale(1) contrast(2.6) brightness(1.05)';
      MX.drawImage(res.segmentationMask, 0, 0, MC.width, MC.height);
      MX.filter = 'none';
      MX.restore();

      // Threshold with a small soft band for feathered edges.
      const id = MX.getImageData(0, 0, MC.width, MC.height);
      const p = id.data;
      for (let i = 0; i < p.length; i += 4) {
        const v = p[i] * 0.299 + p[i + 1] * 0.587 + p[i + 2] * 0.114;
        const o = v >= 150 ? 255 : (v <= 110 ? 0 : Math.round((v - 110) / 40 * 255));
        p[i] = p[i + 1] = p[i + 2] = o;
        p[i + 3] = 255;
      }
      MX.putImageData(id, 0, 0);

      createImageBitmap(MC).then((mb) => {
        post({ t: 'mask', bmp: mb }, [mb]);
      }).catch(() => {});
    } catch (e) {}
  }

  /* ------------------------------------------------------------------ */
  /* Custom video loader + CSP fallback player                          */
  /* ------------------------------------------------------------------ */

  let fbVideo = null;
  let fbUrl = null;
  let fbTimer = 0;
  let fbBusy = false;

  async function sendCustomVideo(reqVersion) {
    stopFallbackPlayback();
    try {
      chrome.storage.local.get(['customVideoData', 'customVideoMeta', 'customVideoVersion'], async (s) => {
        const ver = s.customVideoVersion || 0;
        if (!s.customVideoData) {
          stopFallbackPlayback();
          post({ t: 'custom-video-empty', version: ver });
          return;
        }
        try {
          const res = await fetch(s.customVideoData);
          const buf = await res.arrayBuffer();
          const meta = s.customVideoMeta || {};
          const mime = meta.type || 'video/mp4';
          post({ t: 'custom-video-buf', buf, mime, version: ver || reqVersion || 1 }, [buf]);
        } catch (err) {
          post({ t: 'custom-video-err', msg: String(err && err.message || err) });
        }
      });
    } catch (e) {
      post({ t: 'custom-video-err', msg: 'storage unavailable' });
    }
  }

  function stopFallbackPlayback() {
    if (fbTimer) { clearInterval(fbTimer); fbTimer = 0; }
    if (fbVideo) {
      try { fbVideo.pause(); fbVideo.removeAttribute('src'); fbVideo.load(); } catch (e) {}
      fbVideo = null;
    }
    if (fbUrl) { try { URL.revokeObjectURL(fbUrl); } catch (e) {} fbUrl = null; }
    fbBusy = false;
  }

  function setFallbackPlayback(on) {
    if (!on) { stopFallbackPlayback(); return; }
    if (fbVideo && fbTimer) return;
    try {
      chrome.storage.local.get(['customVideoData', 'customVideoMeta'], async (s) => {
        if (!s.customVideoData) return;
        stopFallbackPlayback();
        const res = await fetch(s.customVideoData);
        const blob = await res.blob();
        fbUrl = URL.createObjectURL(blob);
        const v = document.createElement('video');
        v.muted = true;
        v.loop = true;
        v.playsInline = true;
        v.autoplay = true;
        v.src = fbUrl;
        fbVideo = v;
        try { await v.play(); } catch (e) {}
        fbTimer = setInterval(() => {
          if (!fbVideo || fbBusy || fbVideo.readyState < 2 || !fbVideo.videoWidth) return;
          fbBusy = true;
          createImageBitmap(fbVideo).then((bmp) => {
            fbBusy = false;
            post({ t: 'custom-video-frame', bmp }, [bmp]);
          }).catch(() => { fbBusy = false; });
        }, 33);
      });
    } catch (e) {}
  }

  post({ t: 'hello' });
})();
