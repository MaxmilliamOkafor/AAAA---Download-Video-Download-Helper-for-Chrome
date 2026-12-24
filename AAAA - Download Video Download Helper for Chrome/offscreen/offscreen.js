// StreamClip Pro — offscreen capture document.
//
// Owns everything that has to outlive the service worker: the per-tab capture
// engines, the clips they produce, and the uploads that deliver them. The
// service worker can be suspended at any time; this document is the authority
// on what is being recorded.
//
// Two engines share one interface (select, selectFrom, makeClip, settle,
// finalize, stop, stats): ScpHlsBuffer keeps the broadcaster's own segments,
// ScpTabRecorder records what the tab shows.

// The tail of a stream is saved even when it is short: completeness matters
// more than tidiness. Only an empty or sub-segment remainder is skipped.
const MIN_AUTO_CLIP_SECONDS = 2;

// tabId -> { engine, session, autoFrom, pending, highlight, ending }
const captures = new Map();

const store = new ScpFootageStore();

// url -> { blob, holds, discard }. A clip stays alive until every delivery that needs
// it (local download, Drive, shorts engine) has finished.
const clips = new Map();
let working = 0; // clips being assembled and uploads under way

// Messages to the service worker, which may be starting up: try again rather
// than lose a finished clip to a cold start.
async function tell(message, attempts = 4) {
  for (let i = 1; ; i++) {
    try {
      return await chrome.runtime.sendMessage({ target: "background", ...message });
    } catch (e) {
      if (i >= attempts) return null;
      await new Promise(r => setTimeout(r, 250 * i));
    }
  }
}

// Runs a job that must keep this document open, then lets the service worker
// close it if nothing else needs it.
async function busy(job) {
  working += 1;
  try {
    return await job();
  } finally {
    working -= 1;
    if (working === 0 && captures.size === 0) tell({ type: "offscreen-idle" });
  }
}

// ------------------------------------------------------------------- clips

function releaseClip(url) {
  const clip = clips.get(url);
  if (!clip) return;
  clip.holds -= 1;
  if (clip.holds <= 0) {
    URL.revokeObjectURL(url);
    clips.delete(url);
    if (clip.discard) clip.discard();
  }
}

// Turns footage into files and hands them over for delivery. The footage is
// already chosen, so the buffer may move on, or end, while this runs.
function saveClip(capture, tabId, footage, meta) {
  const last = footage[footage.length - 1];
  const endedAt = last.t + last.duration * 1000;
  for (const s of footage) store.hold(s.bytes); // the buffer may drop them meanwhile
  const progress = { seconds: Math.round(footage.reduce((a, s) => a + s.duration, 0)), fraction: 0 };
  capture.exports.add(progress);
  return busy(async () => {
    try {
      const files = await capture.engine.makeClip(footage, {
        openExport: () => store.openExport(),
        onProgress: fraction => { progress.fraction = fraction; }
      });
      for (const file of files) {
        const url = URL.createObjectURL(file.blob);
        clips.set(url, { blob: file.blob, holds: 1, discard: file.discard });
        const res = await tell({
          type: "clip-ready", tabId, url, session: capture.session, endedAt,
          sizeBytes: file.blob.size, lengthSeconds: file.lengthSeconds, extension: file.extension, ...meta
        });
        if (!res || !res.ok) releaseClip(url); // nobody will ever collect it
      }
      return true;
    } catch (e) {
      const error = e.name === "QuotaExceededError" ? "The disk is full. Free some space and try again: the footage is still buffered." : e.message || String(e);
      await tell({ type: "clip-failed", session: capture.session, error });
      return false;
    } finally {
      capture.exports.delete(progress);
      for (const s of footage) store.release(s.bytes);
    }
  });
}

// Automatic clips cover everything not saved before, by footage number, so
// consecutive clips meet exactly: no gap, no overlap, no double.
function saveAuto(tabId, capture, { final = false } = {}) {
  const footage = capture.engine.selectFrom(capture.autoFrom, { final });
  if (footage.reduce((a, s) => a + s.duration, 0) < MIN_AUTO_CLIP_SECONDS) return false;
  capture.autoFrom = footage[footage.length - 1].n + 1;
  saveClip(capture, tabId, footage, { auto: true });
  return true;
}

// A clip the user asked for. With post-roll it waits, so the aftermath of the
// moment is included.
function saveManual(tabId, capture, durationSeconds, postRollSeconds) {
  if (capture.engine.segments.length === 0) {
    throw new Error("The buffer is still filling — try again in a couple of seconds.");
  }
  const asked = Date.now();
  const save = async () => {
    await capture.engine.settle();
    const extra = Math.min(postRollSeconds, (Date.now() - asked) / 1000);
    const footage = capture.engine.select({ durationSeconds: durationSeconds + extra });
    if (footage.length === 0) {
      await tell({ type: "clip-failed", session: capture.session, error: "Nothing to save: that stretch was all advertising." });
      return;
    }
    await saveClip(capture, tabId, footage, { auto: false });
  };
  if (postRollSeconds > 0) {
    later(capture, postRollSeconds * 1000, save);
    return { pending: true, readyInSeconds: postRollSeconds };
  }
  busy(save);
  return { pending: false };
}

// Schedules a save that is brought forward if the capture ends first.
function later(capture, ms, save) {
  const entry = { save };
  entry.timer = setTimeout(() => {
    capture.pending.delete(entry);
    busy(save);
  }, ms);
  capture.pending.add(entry);
}

async function savePending(capture) {
  const entries = [...capture.pending];
  capture.pending.clear();
  for (const { timer, save } of entries) {
    clearTimeout(timer);
    await save().catch(() => {});
  }
}

// ----------------------------------------------------------------- capture

function newCapture(session) {
  return { engine: null, session, autoFrom: 0, pending: new Set(), exports: new Set(), highlight: null, ending: null };
}

function engineHooks(tabId, capture) {
  return {
    tabId,
    store,
    onEnd: async message => {
      await finish(tabId, { save: capture.engine.settings.autoClipEnabled });
      await tell({ type: "capture-ended", tabId, session: capture.session, error: message });
    },
    isProtected: footage => capture.engine.settings.autoClipEnabled && footage.n >= capture.autoFrom,
    onPressure: () => saveAuto(tabId, capture)
  };
}

// Tries each playlist address in order (the master first, then the rendition
// the player is polling) and keeps the first that works. A master is
// preferred because it exposes every quality the stream offers.
async function startSource({ tabId, playlistUrls, settings, session }) {
  let lastError = new Error("No stream playlist to read.");
  for (const playlistUrl of playlistUrls) {
    const capture = newCapture(session);
    capture.engine = new ScpHlsBuffer({
      ...engineHooks(tabId, capture), playlistUrl, settings,
      refreshUrls: async () => ((await tell({ type: "playlist-urls", tabId }, 1)) || {}).urls || []
    });
    captures.set(tabId, capture);
    try {
      await capture.engine.start();
      return describe(tabId);
    } catch (e) {
      captures.delete(tabId);
      capture.engine.stop();
      lastError = e;
    }
  }
  throw lastError;
}

async function startTab({ tabId, streamId, settings, session }) {
  const capture = newCapture(session);
  capture.engine = new ScpTabRecorder({ ...engineHooks(tabId, capture), streamId, settings, geometry: geometries.get(tabId) });
  captures.set(tabId, capture);
  try {
    await capture.engine.start();
    return describe(tabId);
  } catch (e) {
    captures.delete(tabId);
    throw e;
  }
}

function describe(tabId) {
  const { engine, session } = captures.get(tabId);
  const stats = engine.stats();
  return { tabId, mode: stats.mode, quality: stats.quality, startedAt: engine.startedAt, session };
}

// Ends a capture, saving what the user is owed first. Safe to call twice: a
// stream can end at the very moment its tab is closed.
function finish(tabId, { save }) {
  const capture = captures.get(tabId);
  if (!capture) return Promise.resolve();
  if (!capture.ending) {
    capture.ending = (async () => {
      await capture.engine.finalize();
      flushHighlight(tabId, capture);
      await savePending(capture);
      if (save) saveAuto(tabId, capture, { final: true });
      // Chosen footage is held by the clips being made; the buffer can go.
      captures.delete(tabId);
      geometries.delete(tabId);
      capture.engine.stop();
    })();
  }
  return capture.ending;
}

async function switchQuality(tabId, url) {
  const capture = captures.get(tabId);
  if (!capture || !capture.engine.switchTo) throw new Error("Quality switching needs source mode.");
  // The buffer starts over at the new quality: keep what is owed from the old.
  await savePending(capture);
  if (capture.engine.settings.autoClipEnabled) saveAuto(tabId, capture, { final: true });
  return capture.engine.switchTo(url);
}

function updateSettings(settings) {
  for (const capture of captures.values()) {
    const { engine } = capture;
    // Automation switched on midway starts from now, not from the whole buffer.
    if (settings.autoClipEnabled && !engine.settings.autoClipEnabled) capture.autoFrom = engine.count;
    engine.settings = { ...engine.settings, ...settings };
  }
}

// ------------------------------------------------------------- disk space
//
// There is no limit on how much of a stream is kept, except the disk itself.
// Filling it to the last byte would break the computer and the downloads, so
// near the end the oldest footage makes room for the new, and the user is told.

const DISK_RESERVE = 5 * 1024 ** 3;
let toldDiskFull = 0;

async function watchDisk() {
  if (captures.size === 0) return;
  let missing = DISK_RESERVE - await store.free();
  if (missing <= 0) return;
  let freed = 0;
  for (const { engine } of [...captures.values()].sort((a, b) => b.engine.bytes - a.engine.bytes)) {
    if (freed < missing) freed += engine.makeRoom(missing - freed);
  }
  if (Date.now() - toldDiskFull > 3600_000) {
    toldDiskFull = Date.now();
    tell({ type: "disk-low" });
  }
}
setInterval(() => watchDisk().catch(() => {}), 20_000);

// -------------------------------------------------------------- highlights
//
// Chat activity arrives per second from the stream's page. Each stream gets
// its own detector, so a big channel and a small one are judged against
// their own normal pace. A detected burst becomes a clip of its own,
// assembled once the post-roll has been recorded.

function onChatSignal({ tabId, samples, found, site }) {
  const capture = captures.get(tabId);
  if (!capture || !capture.engine.settings.highlightEnabled) return;
  const settings = capture.engine.settings;
  const h = capture.highlight || (capture.highlight = { saved: [], recent: [], lastSampleAt: 0 });
  if (h.sensitivity !== settings.highlightSensitivity) {
    h.sensitivity = settings.highlightSensitivity;
    h.detector = new ScpHypeDetector({ sensitivity: h.sensitivity });
  }
  h.chatFound = !!found;
  h.site = site || h.site;
  for (const sample of samples || []) {
    h.recent.push(sample);
    if (h.recent.length > 60) h.recent.shift();
    h.lastSampleAt = Date.now();
    const event = h.detector.push(sample);
    if (event) acceptHighlight(tabId, capture, event);
  }
}

function acceptHighlight(tabId, capture, event) {
  const settings = capture.engine.settings;
  const h = capture.highlight;
  if (!scpAllowHighlight(h.saved, event, settings.highlightMaxPerHour)) return;
  h.saved.push(event);
  if (h.saved.length > 200) h.saved.shift();
  const span = scpHighlightWindow(event, { preRoll: settings.highlightPreRoll, postRoll: settings.highlightPostRoll });
  // Wait until the post-roll exists, plus a moment for it to arrive.
  later(capture, Math.max(0, span.until - Date.now()) + 2500, async () => {
    const footage = capture.engine.select(span);
    if (footage.length === 0) return; // all of it was advertising
    await saveClip(capture, tabId, footage, {
      auto: true,
      kind: "highlight",
      highlight: { score: event.score, clipCalls: event.clipCalls, peakRate: Math.round(event.peakRate * 10) / 10 }
    });
  });
}

function flushHighlight(tabId, capture) {
  const open = capture.highlight && capture.highlight.detector.flush(Math.floor(Date.now() / 1000));
  if (open) acceptHighlight(tabId, capture, open);
}

function highlightStats(capture) {
  const h = capture.highlight;
  if (!h) return { chatFound: false, chatActive: false };
  const snap = h.detector.snapshot();
  return {
    chatFound: h.chatFound,
    chatActive: Date.now() - h.lastSampleAt < 15000,
    chatSite: h.site,
    messagesPerMinute: Math.round(h.recent.reduce((a, s) => a + (s.messages || 0), 0) * 60 / Math.max(1, h.recent.length)),
    warm: snap.warm,
    inBurst: snap.inBurst,
    highlightCount: h.saved.length
  };
}

// ---------------------------------------------------------------- delivery

// Uploads one clip to Drive in the background and reports the outcome.
function uploadClipToDrive({ url, clipId, name, folderPath }) {
  return busy(async () => {
    const clip = clips.get(url);
    if (!clip) return tell({ type: "drive-done", clipId, ok: false, error: "Clip expired before upload." });
    let lastReported = 0;
    try {
      const file = await scpDriveUpload({
        blob: clip.blob,
        name,
        folderPath,
        getToken: async force => {
          const res = await tell({ type: "drive-token", force });
          if (!res || !res.ok) throw new Error((res && res.error) || "Google Drive is not connected.");
          return res.token;
        },
        onProgress: fraction => {
          if (fraction - lastReported < 0.05 && fraction < 1) return;
          lastReported = fraction;
          tell({ type: "drive-progress", clipId, fraction }, 1);
        }
      });
      releaseClip(url);
      return tell({ type: "drive-done", clipId, ok: true, id: file.id, webViewLink: file.webViewLink });
    } catch (e) {
      // Keep the clip: the worker may still save it locally, if Drive was its
      // only destination, and releases it after that.
      const res = await tell({ type: "drive-done", clipId, ok: false, url, error: e.message || String(e) });
      if (!res) releaseClip(url);
    }
  });
}

function sendClipToEngine({ url, clipId, engine, base, key, filename, clipLength, title }) {
  return busy(async () => {
    const clip = clips.get(url);
    if (!clip) return tell({ type: "engine-done", clipId, ok: false, engine, error: "Clip expired before it could be sent." });
    try {
      const out = await scpSendToShortsEngine({ engine, base, key, blob: clip.blob, filename, clipLength, title });
      await tell({ type: "engine-done", clipId, ok: true, ...out });
    } catch (e) {
      await tell({ type: "engine-done", clipId, ok: false, engine, error: e.message || String(e) });
    } finally {
      releaseClip(url);
    }
  });
}

// ---------------------------------------------------------------- messages

const geometries = new Map(); // tabId -> latest player position from the page

function need(tabId) {
  const capture = captures.get(tabId);
  if (!capture) throw new Error("This tab isn't being recorded.");
  return capture;
}

const handlers = {
  // Starting something already running is success: the state asked for.
  "start-source-capture": msg => captures.has(msg.tabId) ? describe(msg.tabId) : startSource(msg),
  "start-capture": msg => captures.has(msg.tabId) ? describe(msg.tabId) : startTab(msg),
  "stop-capture": async msg => { await finish(msg.tabId, { save: msg.flushAuto }); },
  "make-clip": msg => {
    const capture = need(msg.tabId);
    if (msg.auto) return { pending: false, skipped: !saveAuto(msg.tabId, capture) };
    return saveManual(msg.tabId, capture, msg.durationSeconds, msg.postRollSeconds || 0);
  },
  "get-stats": msg => {
    const capture = need(msg.tabId);
    return { stats: { ...capture.engine.stats(), pendingClips: capture.pending.size, exports: [...capture.exports], highlights: highlightStats(capture) } };
  },
  "switch-quality": msg => switchQuality(msg.tabId, msg.url),
  "video-rect": msg => {
    geometries.set(msg.tabId, msg.geometry);
    const capture = captures.get(msg.tabId);
    if (capture && capture.engine.setGeometry) capture.engine.setGeometry(msg.geometry);
  },
  "peek-rect": msg => ({ has: !!(geometries.get(msg.tabId) || {}).found }),
  "forget-rect": msg => { if (!captures.has(msg.tabId)) geometries.delete(msg.tabId); },
  "chat-signal": msg => { onChatSignal(msg); },
  "update-settings": msg => { updateSettings(msg.settings); },
  // The service worker rebuilds its registry from this after a restart.
  "list-captures": () => ({
    captures: [...captures.keys()].filter(id => captures.get(id).engine.startedAt).map(describe),
    busy: clips.size + working
  }),
  // How many deliveries will collect this clip. Zero means none will.
  "hold-url": msg => {
    const clip = clips.get(msg.url);
    if (!clip) return;
    clip.holds = msg.holds;
    if (clip.holds <= 0) releaseClip(msg.url);
  },
  "release-url": msg => { releaseClip(msg.url); },
  "engine-upload": msg => { sendClipToEngine(msg); }, // long-running; reports via engine-done
  "drive-upload": msg => { uploadClipToDrive(msg); }  // long-running; reports via drive-done
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return;
  (async () => {
    try {
      const handle = handlers[msg.type];
      if (!handle) throw new Error(`Unknown message: ${msg.type}`);
      sendResponse({ ok: true, ...(await handle(msg)) });
    } catch (e) {
      sendResponse({ ok: false, error: e.message || String(e) });
    }
  })();
  return true;
});
