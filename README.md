# Thanos Snap Cam — Vanish & Virtual Background

**Snap your fingers and vanish from any browser video call.** Thanos-style dust
dissolve, fast fade, virtual backgrounds, and an auto-filled "empty room" — all
processed **100% locally** in your browser. Nothing is uploaded, ever.

Works wherever your browser opens a camera: **Google Meet, Zoom Web, WhatsApp
Web, Microsoft Teams (web), Jitsi, Whereby, Webex Web, Skype Web** and any site
using the standard camera API.

> Not affiliated with Marvel. Snap responsibly.

---

## What's new in v1.5

- **Clean 5-Tab Popup UI (`Feed`, `Effects`, `Lag`, `Mic FX`, `Cam`):**
  reorganized controls with zero clutter.
- **Attentive Loop Recorder:** record yourself sitting/nodding (configurable
  `Auto` manual stop or `3s–15s` duration, `480p`/`720p` size, seamless
  ping-pong loop) and play it continuously.
- **Instant Freeze Frame & BRB Overlay:** freeze your last frame (`Alt+Shift+F`)
  or show a spinning `Reconnecting...` / `Low Bandwidth` / custom BRB overlay.
- **Composable Voice Changer & Ambient Sounds:** real-time `Deep Voice`,
  `High-Pitch`, `Robot`, `Echo`, plus procedural `Keyboard Typing`, `Soft Rain`,
  and `Room Fan` background sounds — all combinable with **Slow Internet Voice
  Glitch** ("atak-atak ke") and **Zero-Noise Silent Mic** (`Alt+Shift+M`).
- **Face Privacy & Webcam Adjustments:** blur/pixelate/emoji mask over your
  face, plus crop zoom, brightness, contrast, and color filters (`B&W`,
  `Cinema`, `Warm`).
- **On-Page Floating Quick Bar & Uninstall Feedback Page:** draggable quick
  pill on calls + `feedback.html` uninstall feedback form.

## What's new in v1.4

- **Slow Internet / Glitch Effect (Video + Voice):** simulate realistic
  high-ping internet lag with frame freezes, slow-motion stutter, low-bitrate
  pixelation, packet-loss tear glitches, and voice chop/delay — with an
  adjustable **Ping / Lag Delay** slider (`0.15s–2.5s`) and **Glitch Intensity**
  (`Light / Medium / Heavy`).
- **Zero-Noise Silent Mic (Open Mic):** keeps your microphone visibly open and
  active in Google Meet / browser calls while sending 100% digital zero-noise
  silence (zero background sound transmitted).

## What's new in v1.3

- **Multi-participant visual picker:** see live thumbnail previews + extracted
  participant names / screen-share labels right in the popup, or use
  **Pick on Page / Click Tile** to click directly on any person or screen
  share in Google Meet / Zoom / Teams.
- **Orientation controls (Flip H / Flip V / Rotate 90°):** fix inverted,
  mirrored, or sideways video feeds in real time.
- **Region-Capture Antidote (`CropTarget`):** if a host tile uses a protected
  or cross-origin embed that cannot be read directly from the DOM, the tile
  picker offers 1-click tab region capture cropped to that exact tile.
- **Stronger Google Meet tracking:** ignores Meet's `[data-is-self="true"]`
  self-view and polls active `RTCPeerConnection` receivers dynamically.

## What's new in v1.2

- **Mirror host video (hide your face):** automatically captures the host/remote
  participant's video or screen share on the call (`RTCPeerConnection`, DOM/iframe
  `<video>`, or active `<canvas>`) and outputs it as your camera feed instead of
  your face. Includes a live video target selector in the popup.
- **Pick Tab / Window / Screen:** stream any other browser tab, window, or
  screen directly as your camera feed.
- **Custom Video upload (Camera & Background):** upload your own video (up to
  50 MB) to replace your camera feed completely or play as a looping virtual
  background behind you.
- **Developer credit & GitHub link** in the extension footer.

## What's new in v1.1

- **Real-room auto-fill (much better):** the extension now continuously learns
  the actual room behind you while you move. When you vanish, the **real room**
  is shown where you were standing — not a blurry smear.
- **Much lighter on the CPU/GPU:** "None" background mode is now a true
  pass-through while you are visible (no per-frame processing), segmentation
  runs at ~15 fps on a downscaled frame, and all heavy blur filters were
  removed from the per-frame path. Camera start is faster too.

---

## 1. Install (one-time, ~1 minute)

Works on **Chrome, Edge, Brave, Opera, Vivaldi** and other Chromium browsers
(version 111 or newer).

1. **Unzip** this folder somewhere permanent (e.g. `Documents/ThanosSnapCam`).
2. Open your browser and go to:
   - Chrome / Brave / Opera: `chrome://extensions`
   - Edge: `edge://extensions`
3. Turn ON **Developer mode** (toggle, usually top-right).
4. Click **Load unpacked** and select the unzipped `thanos-snap-cam` folder
   (the folder that contains `manifest.json`).
5. Pin the extension: click the puzzle-piece icon → pin **Thanos Snap Cam**.

## 2. Use it on a call

1. Join any browser video call (or open the built-in **test page** — see below).
   The extension arms itself automatically the moment the site opens your camera.
2. Click the extension icon to open the control panel.
3. **Snap**:
   - Snap (or clap) near the microphone — the extension hears the snap and you
     dissolve into golden dust, or
   - Press **Alt+Shift+S**, or
   - Click the **SNAP!** button in the popup.
4. **Come back**: press **Alt+Shift+S** again or click **Come back** in the popup.
   (Mic snaps never accidentally bring you back.)

The extension icon badge shows the live state: **ON** (armed) / **GONE** (vanished).

## 3. What the other side sees

- **Vanish style – Thanos dust**: your body breaks into dust particles that
  drift away over ~2.4 s (adjustable). You are completely gone.
- **Vanish style – Fast fade**: you fade out in under a second.
- While gone with Background = **None**, your spot is filled with the
  **real room** the extension learned while you were moving (pixels behind you
  are captured as soon as they become visible, and remaining holes are
  seamlessly patched) — so the call shows a normal-looking empty seat.
- Background **Blur** keeps your room but blurred, with you always sharp.
- **Background** options (independent of vanishing): Deep space / Aurora /
  Beach presets, any image from your device, a solid color, or blur.

## 4. Built-in camera test page

1. Open the extension popup → **Open camera test page**.
2. Click **Start camera** — this page runs the exact same pipeline your calls
   use, so you can rehearse the snap, tune sensitivity, and preview backgrounds
   without joining a real meeting.

## 5. Settings reference

| Setting | What it does |
| --- | --- |
| Effect enabled (global) | Master switch. Off = raw camera everywhere. |
| On this site | Disable per-site (e.g. keep it off for work calls). |
| Snap sound detection | Mic listens for a snap/clap transient. |
| Sensitivity | Low = needs a loud snap; High = reacts to soft snaps (more false positives). |
| Vanish style | Thanos dust or Fast fade. |
| Dust speed / amount | Dissolve duration (0.8–4.5 s) and particle density. |
| Auto come-back | Safety timer: reappear after 1/2/5 minutes if you forget. |
| Background | None / Blur / Preset / Solid color / Your image. |

## 6. Privacy

- All frame processing (segmentation + compositing) happens **inside your
  browser**, on your device, in this extension's sandbox.
- No analytics, no network requests, no remote code. The MediaPipe model is
  bundled inside the extension.
- Your custom background image is stored only in the extension's local storage
  on your machine.

## 7. Troubleshooting

- **Effect not showing on a call**
  1. Reload the meeting tab after installing/updating settings.
  2. Check the popup: *Effect enabled* and *On this site* must both be ON.
  3. Verify the badge says **ON** while your camera is live.
  4. Test on the built-in test page first — if it works there but not on a
     meeting site, fully reload that site (Ctrl+Shift+R).
- **Snap detection not firing** — allow microphone access to the site, raise
  sensitivity, and try the test page mic meter. Very noisy rooms may need
  sensitivity *Low*; quiet rooms work best on *Medium*.
- **Looks slightly slow** — close other heavy tabs. v1.1 removed the heavy
  per-frame filters; if a machine is still weak, the effect runs at up to
  720p/30 fps and scales down automatically.
- **The vanished-room fill looks odd right after joining** — give it a few
  seconds and move a little: the room model fills in as the area behind you
  becomes visible. It locks at the moment you vanish.
- **Zoom desktop app / mobile apps** — not supported (the extension only works
  inside the browser). Use Zoom in the browser instead.
- **Firefox/Safari** — not supported; the engine needs Chromium 111+.

## 8. Uninstall

`chrome://extensions` → Thanos Snap Cam → **Remove**. Nothing is left behind.

## 9. Files in this package

```
thanos-snap-cam/
├── manifest.json            # MV3 manifest
├── background.js            # service worker (badge, shortcut relay)
├── content/
│   ├── inject-main.js       # MAIN-world engine: camera override + effects
│   └── bridge.js            # isolated-world relay (storage <-> page)
├── frame/
│   ├── frame.html           # hidden engine page (extension origin)
│   └── frame.js             # MediaPipe selfie segmentation worker
├── libs/selfie_segmentation # bundled MediaPipe model + wasm (no CDN)
├── popup/                   # control panel UI
├── assets/                  # icons + background presets
├── test.html / test.js      # camera test page
└── README.md
```
