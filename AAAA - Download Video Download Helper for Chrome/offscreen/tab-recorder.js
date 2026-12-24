// Records what a tab shows, for sites without a readable HLS stream.
//
// The tab's picture is drawn onto a canvas of fixed size, cropped to the
// player, and encoded by Chrome's own recorder straight to MP4. The size never
// changes during a recording: theater mode, fullscreen or a resized window
// change what is drawn, not the file's format, which editors rely on.
//
// The recorder emits the MP4 in fragments. They are kept in the same shape as
// the source buffer's segments, so clips, automation and highlights work the
// same way in both modes.

const SCP_KEYFRAME_MS = 2000; // a clip can open at any keyframe

function scpPickRecorderType(preference) {
  const video = {
    h264: ["avc1.640033", "avc1.640028", "avc1"],
    vp9: ["vp9"],
    av1: ["av01.0.12M.08", "av01.0.08M.08", "av01"]
  };
  const order = preference in video ? [preference, "h264", "vp9"] : ["h264", "vp9"];
  // AAC is the most compatible sound; where Chrome has no AAC encoder
  // (Linux), Opus takes its place.
  for (const codec of order) {
    for (const audio of ["mp4a.40.2", "opus"]) {
      for (const v of video[codec]) {
        const type = `video/mp4;codecs="${v},${audio}"`;
        if (MediaRecorder.isTypeSupported(type)) return type;
      }
    }
  }
  if (MediaRecorder.isTypeSupported("video/mp4")) return "video/mp4";
  throw new Error("This version of Chrome can't record MP4. Please update Chrome.");
}

// The file's picture size: the video's own resolution within the cap, or the
// whole tab when the player's position is unknown. Always even, as encoders
// require.
function scpOutputSize({ frameWidth, frameHeight, geometry, cap }) {
  let width = frameWidth;
  let height = frameHeight;
  if (geometry && geometry.found) {
    const cropHeight = geometry.rect.height * (frameHeight / geometry.viewport.height);
    const native = geometry.native && geometry.native.height ? geometry.native : geometry.rect;
    height = Math.max(native === geometry.rect ? cropHeight : native.height, 2);
    width = height * (native.width / native.height);
  }
  const scale = Math.min(1, cap.width / width, cap.height / height);
  const even = v => Math.max(2, Math.round((v * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

// Which part of the captured frame to draw, and where on the canvas: the
// player's rectangle, scaled to fit without distortion.
function scpDrawPlan({ frameWidth, frameHeight, geometry, width, height }) {
  let sx = 0, sy = 0, sw = frameWidth, sh = frameHeight;
  if (geometry && geometry.found) {
    const kx = frameWidth / geometry.viewport.width;
    const ky = frameHeight / geometry.viewport.height;
    // Round inwards, so no line of the surrounding page slips in.
    sx = Math.min(frameWidth - 2, Math.max(0, Math.ceil(geometry.rect.x * kx)));
    sy = Math.min(frameHeight - 2, Math.max(0, Math.ceil(geometry.rect.y * ky)));
    sw = Math.max(2, Math.min(frameWidth, Math.floor((geometry.rect.x + geometry.rect.width) * kx)) - sx);
    sh = Math.max(2, Math.min(frameHeight, Math.floor((geometry.rect.y + geometry.rect.height) * ky)) - sy);
  }
  const scale = Math.min(width / sw, height / sh);
  let dw = Math.round(sw * scale), dh = Math.round(sh * scale);
  // A pixel or two of rounding is not worth a black line.
  if (width - dw <= 4) dw = width;
  if (height - dh <= 4) dh = height;
  return { sx, sy, sw, sh, dx: Math.round((width - dw) / 2), dy: Math.round((height - dh) / 2), dw, dh };
}

class ScpTabRecorder {
  constructor({ tabId, streamId, geometry, settings, onEnd, isProtected, onPressure, store }) {
    this.tabId = tabId;
    this.streamId = streamId;
    this.geometry = settings.cropToVideo ? geometry || null : null;
    this.settings = settings;
    this.onEnd = onEnd || (() => {});
    this.isProtected = isProtected || (() => false);
    this.onPressure = onPressure || (() => {});

    this.store = store || { put: async blob => blob, drop() {} };

    this.segments = []; // [{ n, seq, duration, t, bytes: Blob, init, key, frames }]
    this.bytes = 0;
    this.count = 0;
    this.init = null;
    this.initBytes = null;
    this.startedAt = Date.now();
    this.clockStart = null;  // wall time of the recording's 0:00
    this.stopped = false;
    this.adWindows = [];     // [{ start, end }] epoch ms spans that were ads
    this.adStartedAt = null;
    this.adSeconds = 0;
    this.chunkQueue = Promise.resolve();
    if (geometry) this.setAd(!!geometry.isAd);
  }

  async start() {
    const cap = SCP_RESOLUTIONS[this.settings.resolutionCap] || SCP_RESOLUTIONS[1080];
    const source = { chromeMediaSource: "tab", chromeMediaSourceId: this.streamId };
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: source },
      video: { mandatory: { ...source, maxWidth: cap.width, maxHeight: cap.height, maxFrameRate: this.settings.frameRate } }
    });
    try {
      // Capturing a tab silences it; play its sound back so the viewer still
      // hears the stream.
      this.audio = new AudioContext();
      if (this.audio.state === "suspended") this.audio.resume().catch(() => {});
      this.audio.createMediaStreamSource(this.stream).connect(this.audio.destination);

      const track = this.stream.getVideoTracks()[0];
      track.addEventListener("ended", () => this.#end("The tab was closed or stopped being shared."));
      await this.#startPicture(track, cap);
      this.#startRecorder();
    } catch (e) {
      this.stop();
      throw e;
    }
    return { quality: `${this.canvas.height}p`, width: this.canvas.width, height: this.canvas.height };
  }

  // Draws every captured frame, as it arrives, onto the fixed-size canvas.
  async #startPicture(track, cap) {
    this.frames = new MediaStreamTrackProcessor({ track }).readable.getReader();
    const first = await Promise.race([
      this.frames.read(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("The tab is not showing anything to record.")), 8000))
    ]);
    if (first.done) throw new Error("The tab is not showing anything to record.");
    const frameWidth = first.value.displayWidth;
    const frameHeight = first.value.displayHeight;
    const size = scpOutputSize({ frameWidth, frameHeight, geometry: this.geometry, cap });

    this.canvas = document.createElement("canvas");
    Object.assign(this.canvas, size);
    this.context = this.canvas.getContext("2d", { alpha: false });
    this.context.imageSmoothingQuality = "high";
    this.picture = this.canvas.captureStream(0);
    this.pictureTrack = this.picture.getVideoTracks()[0];
    this.#draw(first.value);

    (async () => {
      while (!this.stopped) {
        const { value, done } = await this.frames.read();
        if (done) return;
        this.#draw(value);
      }
    })().catch(() => { /* the track's "ended" event reports it */ });
    // A tab sends no frames while nothing on it moves. Repeat the last one,
    // so the recording keeps its pace through a still picture.
    this.heartbeat = setInterval(() => {
      if (Date.now() - this.lastDraw < 400) return;
      this.context.drawImage(this.canvas, 0, 0);
      this.pictureTrack.requestFrame();
    }, 500);
  }

  #draw(frame) {
    try {
      const { width, height } = this.canvas;
      const key = `${frame.displayWidth}x${frame.displayHeight}`;
      if (this.planFor !== key) {
        this.plan = scpDrawPlan({ frameWidth: frame.displayWidth, frameHeight: frame.displayHeight, geometry: this.geometry, width, height });
        this.planFor = key;
        this.context.fillStyle = "#000";
        this.context.fillRect(0, 0, width, height);
      }
      const p = this.plan;
      this.context.drawImage(frame, p.sx, p.sy, p.sw, p.sh, p.dx, p.dy, p.dw, p.dh);
      this.pictureTrack.requestFrame();
      this.lastDraw = Date.now();
    } finally {
      frame.close();
    }
  }

  // Player position from the page. A player that is briefly not found (page
  // redraw, scrolled away) keeps its last known place.
  setGeometry(geometry) {
    if (!geometry) return;
    this.setAd(!!geometry.isAd);
    if (!geometry.found || !this.settings.cropToVideo) return;
    this.geometry = geometry;
    this.planFor = null;
  }

  // Recording continues through ads; their time is noted and left out of
  // clips, which keeps the recording itself in one piece.
  setAd(isAd) {
    if (isAd && this.settings.excludeAds !== false) {
      if (this.adStartedAt == null) this.adStartedAt = Date.now();
    } else if (this.adStartedAt != null) {
      this.adWindows.push({ start: this.adStartedAt, end: Date.now() });
      this.adSeconds += (Date.now() - this.adStartedAt) / 1000;
      this.adStartedAt = null;
    }
  }

  #isAd(segment) {
    const end = segment.t + segment.duration * 1000;
    if (this.adStartedAt != null && end > this.adStartedAt) return true;
    return this.adWindows.some(w => segment.t < w.end && end > w.start);
  }

  #startRecorder() {
    const mixed = new MediaStream([this.pictureTrack, ...this.stream.getAudioTracks()]);
    this.recorder = new MediaRecorder(mixed, {
      mimeType: scpPickRecorderType(this.settings.codecPreference),
      videoBitsPerSecond: this.settings.videoBitrateMbps * 1_000_000,
      audioBitsPerSecond: this.settings.audioBitrateKbps * 1000,
      videoKeyFrameIntervalDuration: SCP_KEYFRAME_MS
    });
    this.recorder.addEventListener("start", () => { this.clockStart = Date.now(); });
    this.recorder.addEventListener("dataavailable", ev => {
      // Chunks are read asynchronously but must be taken in order.
      this.chunkQueue = this.chunkQueue.then(() => this.#take(ev.data)).catch(e => {
        console.warn("StreamClip: unreadable recorder data:", e.message);
      });
    });
    this.recorder.addEventListener("error", ev => {
      this.#end(`Recording failed (${(ev.error && ev.error.message) || "encoder error"}).`);
    });
    this.recorder.start(1000);
  }

  // Splits recorder output into fragments and files each under its time.
  async #take(blob) {
    if (!blob || blob.size === 0) return;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (!this.init) {
      this.init = scpParseMp4Init(bytes);
      if (!this.init) throw new Error("no MP4 header");
      this.initBytes = bytes;
    }
    const view = new DataView(bytes.buffer);
    let from = null;
    for (let pos = 0; pos + 8 <= bytes.byteLength;) {
      const size = view.getUint32(pos) || bytes.byteLength - pos;
      const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
      if (type === "moof") from = pos;
      if (type === "mdat" && from != null) {
        const end = pos + size;
        const runs = scpParseMp4Fragments(bytes.subarray(from, end), this.init);
        if (runs.length) {
          const span = scpMp4Span(runs);
          const video = runs.filter(r => r.track.handler === "vide").reduce((a, r) => a + r.samples.length, 0);
          const file = await this.store.put(blob.slice(from, end));
          if (this.stopped) { this.store.drop(file); return; }
          this.segments.push({
            n: this.count, seq: this.count++,
            t: (this.clockStart || this.startedAt) + span.start * 1000,
            duration: span.end - span.start,
            bytes: file, init: this.initBytes, key: span.key, frames: video
          });
          this.bytes += end - from;
          this.latest = span.end;
        }
        from = null;
      }
      pos += size;
    }
    this.#prune();
  }

  #seconds() {
    const last = this.segments[this.segments.length - 1];
    return last ? (last.t - this.segments[0].t) / 1000 + last.duration : 0;
  }

  #prune() {
    const maxSeconds = scpBufferSeconds(this.settings); // 0 = unlimited
    const maxBytes = (this.settings.maxBufferMB || 0) * 1024 * 1024;
    const over = factor => (maxSeconds && this.#seconds() > maxSeconds * factor) || (maxBytes && this.bytes > maxBytes * factor);
    while (this.segments.length > 1 && over(1)) {
      if (this.isProtected(this.segments[0]) && !over(2)) {
        this.onPressure();
        break;
      }
      this.#dropOldest();
    }
    if (this.segments.length) this.adWindows = this.adWindows.filter(w => w.end >= this.segments[0].t);
  }

  #dropOldest() {
    const { bytes } = this.segments.shift();
    this.bytes -= bytes.size;
    this.store.drop(bytes);
  }

  // See ScpHlsBuffer.makeRoom.
  makeRoom(bytes) {
    const before = this.bytes;
    while (this.segments.length > 1 && before - this.bytes < bytes && !this.isProtected(this.segments[0])) this.#dropOldest();
    return before - this.bytes;
  }

  // Waits for footage up to this moment: the encoder hands it over in pieces
  // of a second or two.
  async settle() {
    if (this.stopped || !this.recorder || this.recorder.state !== "recording") { await this.chunkQueue; return; }
    const target = (Date.now() - this.clockStart) / 1000 - 0.15;
    try { this.recorder.requestData(); } catch { /* just stopped */ }
    for (let i = 0; i < 30 && (this.latest || 0) < target && !this.stopped; i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    await this.chunkQueue;
  }

  // Ends the recording and takes in its last pieces. Footage stays available
  // until stop().
  async finalize() {
    if (this.recorder && this.recorder.state !== "inactive") {
      const done = new Promise(r => this.recorder.addEventListener("stop", r, { once: true }));
      this.recorder.stop();
      await Promise.race([done, new Promise(r => setTimeout(r, 3000))]);
    }
    await this.chunkQueue;
  }

  // Ends a selection's start on the nearest keyframe at or before `index`.
  #fromKey(index) {
    while (index > 0 && !this.segments[index].key) index--;
    return this.segments.slice(index);
  }

  select({ durationSeconds = 0, since = null, until = null } = {}) {
    if (this.segments.length === 0) return [];
    const last = this.segments[this.segments.length - 1];
    const from = since != null ? since : last.t + last.duration * 1000 - durationSeconds * 1000;
    // The last fragment that begins at or before the wanted moment.
    let index = 0;
    while (index + 1 < this.segments.length && this.segments[index + 1].t <= from) index++;
    return this.#fromKey(index).filter(s => (until == null || s.t < until) && !this.#isAd(s));
  }

  // Footage from number n on, for automation. Unless this is the last clip it
  // stops before the newest keyframe, so the next one can open there and
  // consecutive clips meet exactly.
  selectFrom(n, { final = false } = {}) {
    let list = this.segments.filter(s => s.n >= n);
    if (!final) {
      let cut = list.length - 1;
      while (cut > 0 && !list[cut].key) cut--;
      list = list.slice(0, Math.max(0, cut));
    }
    return list;
  }

  async makeClip(request, { openExport = null, onProgress = null } = {}) {
    const selected = (Array.isArray(request) ? request : this.select(request)).filter(s => !this.#isAd(s));
    if (selected.length === 0) throw new Error("The buffer is still warming up — try again in a couple of seconds.");
    const files = await scpSegmentsToMp4(selected.map(s => ({ ...s, blob: s.bytes })), { openExport, onProgress });
    return files.map(f => ({ blob: f.blob, lengthSeconds: Math.round(f.durationSeconds), extension: "mp4", discard: f.discard }));
  }

  stats() {
    const seconds = this.#seconds();
    const recent = this.segments.slice(-8);
    const span = recent.reduce((a, s) => a + s.duration, 0);
    return {
      mode: "tab",
      bufferedSeconds: Math.round(seconds),
      maxBufferSeconds: scpBufferSeconds(this.settings), // 0 = unlimited
      bufferedBytes: this.bytes,
      startedAt: this.startedAt,
      width: this.canvas ? this.canvas.width : 0,
      height: this.canvas ? this.canvas.height : 0,
      quality: this.canvas ? `${this.canvas.height}p` : "",
      // Measured from what was recorded, not from the settings.
      frameRate: span > 2 ? Math.round(recent.reduce((a, s) => a + s.frames, 0) / span) : 0,
      bitrateMbps: seconds >= 4 ? (this.bytes * 8) / seconds / 1e6 : 0,
      codec: scpCodecLabel(this.recorder ? this.recorder.mimeType : ""),
      container: "mp4",
      cropped: !!(this.geometry && this.geometry.found),
      audible: !!this.audio && this.audio.state === "running",
      adSecondsExcluded: Math.round(this.adSeconds + (this.adStartedAt != null ? (Date.now() - this.adStartedAt) / 1000 : 0)),
      inAdBreak: this.adStartedAt != null,
      variants: [],
      segmentCount: this.segments.length
    };
  }

  async #end(message) {
    if (this.ending || this.stopped) return;
    this.ending = true;
    try { await this.onEnd(message); } catch { /* the owner reports its own errors */ }
    this.stop();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.heartbeat);
    if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop();
    if (this.frames) this.frames.cancel().catch(() => {});
    if (this.pictureTrack) this.pictureTrack.stop();
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    if (this.audio) this.audio.close().catch(() => {});
    for (const s of this.segments) this.store.drop(s.bytes);
    this.segments = [];
    this.bytes = 0;
  }
}

if (typeof globalThis !== "undefined") {
  Object.assign(globalThis, { ScpTabRecorder, scpPickRecorderType, scpOutputSize, scpDrawPlan });
}
if (typeof module !== "undefined" && module.exports) module.exports = { scpOutputSize, scpDrawPlan };
