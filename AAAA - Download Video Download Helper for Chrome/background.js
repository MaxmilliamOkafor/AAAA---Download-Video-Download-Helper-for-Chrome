// StreamClip Pro — background service worker.
// Owns the session registry, routes work to the offscreen capture document,
// and turns finished clips into downloads + notifications.

importScripts("shared/settings.js", "shared/hls-parse.js", "drive-auth.js");

const OFFSCREEN_URL = "offscreen/offscreen.html";

// MV3 terminates this service worker after ~30s idle, which would wipe any
// plain in-memory state while the offscreen document keeps recording. All
// cross-invocation state therefore lives in chrome.storage.session, with
// these Maps acting only as a warm cache for the current invocation.

// tabId -> { tabId, title, url, site, streamer, startedAt, status, mode, lastError }
const sessions = new Map();
// downloadId -> { url, clipId } for local saves still in progress
const pendingDownloads = new Map();
// tabId -> page the user stopped there; automatic starts leave that page alone.
const manualStops = new Map();
// tabId -> { first, latest }, each { url, seenAt } — stream playlists the tab requested.
const playlistsByTab = new Map();

const HISTORY_LIMIT = 200;
const AUTO_CLIP_ALARM = "scp-auto-clip";
const PLAYLIST_TTL_MS = 5 * 60 * 1000;

// Starts in flight, keyed by tab. The popup's auto-start and a user click can
// fire together; both must resolve to the same outcome instead of the second
// one reporting the tab as already monitored.
const startsInFlight = new Map();

let hydratePromise = null;

// Shared promise, not a boolean: concurrent callers must all wait for the
// same hydration to finish, or the later ones proceed against empty state.
function hydrate() {
  if (!hydratePromise) hydratePromise = doHydrate();
  return hydratePromise;
}

async function doHydrate() {
  const stored = await chrome.storage.session.get([
    "sessions", "playlists", "manualStops", "pendingDownloads"
  ]);
  for (const [k, v] of Object.entries(stored.pendingDownloads || {})) pendingDownloads.set(Number(k), v);
  for (const [k, v] of Object.entries(stored.playlists || {})) playlistsByTab.set(Number(k), v);
  for (const [k, v] of Object.entries(stored.manualStops || {})) manualStops.set(Number(k), v);
  for (const [k, v] of Object.entries(stored.sessions || {})) sessions.set(Number(k), v);

  // The offscreen document is the authority on what is actually recording.
  // Rebuild the registry from it, so a restarted worker neither forgets live
  // captures nor advertises dead ones.
  const live = await liveCaptures();
  if (live === null) return; // it did not answer: keep what we knew
  const known = new Map(sessions);
  sessions.clear();
  for (const capture of live) {
    sessions.set(capture.tabId, {
      ...capture.session, ...known.get(capture.tabId),
      tabId: capture.tabId, startedAt: capture.startedAt, mode: capture.mode, quality: capture.quality, status: "recording"
    });
  }
  await persistSessions();
  updateBadge();
}

// What the offscreen document is recording: [] when it isn't open, null when
// it is open but does not answer.
async function liveCaptures() {
  if (!(await chrome.offscreen.hasDocument())) return [];
  for (let i = 0; i < 5; i++) {
    const live = await toOffscreen({ type: "list-captures" });
    if (live.ok) return live.captures;
    await new Promise(r => setTimeout(r, 200)); // still loading
  }
  return null;
}

// Every answer has an `ok`; a missing or busy document reads as a failure.
async function toOffscreen(message) {
  try {
    const res = await chrome.runtime.sendMessage({ target: "offscreen", ...message });
    return res || { ok: false, error: "The recorder did not answer." };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function persistSessions() {
  await chrome.storage.session.set({ sessions: Object.fromEntries(sessions) });
  // Unattended recording ends when the computer sleeps: hold it awake (the
  // screen may still turn off) for as long as something is being recorded.
  const { keepAwake } = await scpLoadSettings();
  if (keepAwake && sessions.size > 0) chrome.power.requestKeepAwake("system");
  else chrome.power.releaseKeepAwake();
}

async function persistPlaylists() {
  await chrome.storage.session.set({ playlists: Object.fromEntries(playlistsByTab) });
}

async function persistManualStops() {
  await chrome.storage.session.set({ manualStops: Object.fromEntries(manualStops) });
}

// Watch for the stream's own HLS playlist so we can buffer original segments
// instead of re-encoding the rendered tab. Observation only — nothing is
// blocked, redirected or modified.
chrome.webRequest.onBeforeRequest.addListener(
  details => {
    if (details.tabId < 0) return; // our own fetches from the offscreen document
    if (!/\.m3u8(\?|$)/i.test(details.url)) return;
    notePlaylist(details.tabId, details.url, Date.now()).catch(() => {});
  },
  { urls: ["<all_urls>"], types: ["xmlhttprequest", "media", "other"] }
);

// Recognises master playlist addresses and what they identify. Twitch names
// the channel (…/channel/hls/<name>.m3u8); Kick's (Amazon IVS) carry a channel
// id that the page's address does not mention. Null for anything else.
function masterPlaylist(url) {
  const twitch = /\/channel\/hls\/([^/.?]+)\.m3u8/i.exec(url);
  if (twitch) return { id: url.split("?")[0], channel: decodeURIComponent(twitch[1]).toLowerCase() };
  const ivs = /\.channel\.([A-Za-z0-9]+)\.m3u8/.exec(url);
  return ivs ? { id: ivs[1], channel: null } : null;
}

// Per tab: `first`, the playlist the player opened with (the master, which
// lists every quality), and `latest`, whatever it polls now, always fresh.
// `next` is another stream's master seen on the same page: a hover preview,
// or the channel the page is just about to switch to.
async function notePlaylist(tabId, url, now) {
  // Stored addresses first: a worker that just woke up must not mistake the
  // rendition being polled for the master it saw an hour ago.
  await hydrate();
  const entry = playlistsByTab.get(tabId);
  const seen = { url, seenAt: now, ...masterPlaylist(url) };
  let save = true;
  if (!entry) {
    playlistsByTab.set(tabId, { first: seen, latest: seen });
  } else if (!seen.id) {
    // Rendition polls arrive every ~2s; persisting each one is pointless.
    save = now - entry.latest.seenAt > 30_000;
    entry.latest = seen;
  } else if (seen.id === entry.first.id || !entry.first.id) {
    entry.first = seen;
  } else {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (seen.channel && tab && scpPageChannel(tab.url) === seen.channel) playlistsByTab.set(tabId, { first: seen, latest: seen });
    else entry.next = seen;
  }
  if (save) await persistPlaylists();
  await maybeAutoMonitor(tabId);
}

// The tab moved to another page: carry over only what belongs to it.
function movePlaylists(tabId, url) {
  const entry = playlistsByTab.get(tabId);
  if (!entry) return;
  const channel = scpPageChannel(url);
  const belongs = seen => seen && seen.id && Date.now() - seen.seenAt < 15_000 && (seen.channel ? seen.channel === channel : seen === entry.next);
  const seen = [entry.next, entry.first].find(belongs);
  if (seen) playlistsByTab.set(tabId, { first: seen, latest: seen });
  else playlistsByTab.delete(tabId);
}

// Candidate playlist addresses for a tab, best first.
function playlistUrls(tabId) {
  const entry = playlistsByTab.get(tabId);
  if (!entry) return [];
  if (Date.now() - Math.max(entry.first.seenAt, entry.latest.seenAt) > PLAYLIST_TTL_MS) return [];
  return [...new Set([entry.first.url, entry.latest.url])];
}

// Hands-free start: when a live channel page begins playing, buffer it
// without waiting for a click. Only source capture can do this — recording a
// tab's pixels requires the user to invoke the extension on that tab.
const autoMonitorAfter = new Map(); // tabId -> earliest next attempt

async function maybeAutoMonitor(tabId) {
  if (sessions.has(tabId) || startsInFlight.has(tabId)) return;
  if (Date.now() < (autoMonitorAfter.get(tabId) || 0)) return;
  autoMonitorAfter.set(tabId, Date.now() + 30_000); // no retry storms
  const settings = await scpLoadSettings();
  if (!settings.autoMonitor || settings.captureMode === "tab") return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !scpIsLiveChannelPage(tab.url || "")) return;
  const res = await startCapture(tabId, { auto: true, sourceOnly: true });
  // What this page plays can't be recorded this way (an old broadcast, say):
  // leave it alone until the page changes.
  if (!res.ok && /recording, not a live|encrypted|sound separately/.test(res.error)) autoMonitorAfter.set(tabId, Infinity);
}

let creatingOffscreen = null;

async function ensureOffscreenDocument() {
  if (await chrome.offscreen.hasDocument()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ["USER_MEDIA", "BLOBS"],
        justification:
          "Records tab audio/video into a rolling replay buffer so the user can save clips of live streams they are watching."
      })
      .catch(err => {
        // Two starts racing (or a restarted worker) can both pass the
        // hasDocument() check. A document that already exists is exactly
        // what the caller wanted, so this is success, not failure.
        if (!/single offscreen document/i.test(err && err.message)) throw err;
      })
      .finally(() => (creatingOffscreen = null));
  }
  await creatingOffscreen;
}

// Every capture shares one offscreen document, so closing it kills them all.
// Only close when the document itself confirms it has nothing left to do.
async function maybeCloseOffscreen() {
  if (startsInFlight.size > 0 || !(await chrome.offscreen.hasDocument())) return;
  const live = await toOffscreen({ type: "list-captures" });
  if (!live.ok || live.captures.length > 0 || live.busy > 0) return;
  try { await chrome.offscreen.closeDocument(); } catch { /* already closed */ }
}

// Injects the player locator and waits briefly for its first report, so the
// crop is known before recording starts rather than a second into the clip.
async function injectVideoLocator(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content/video-locator.js"]
    });
  } catch (e) {
    return; // restricted page, or no host access — fall back to full-tab
  }
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    if ((await toOffscreen({ type: "peek-rect", tabId })).has) return;
    await new Promise(r => setTimeout(r, 150));
  }
}

function updateBadge() {
  const active = [...sessions.values()].filter(s => s.status === "recording").length;
  chrome.action.setBadgeText({ text: active > 0 ? String(active) : "" });
  chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
}

function notify(id, title, message) {
  chrome.notifications.create(id, {
    type: "basic",
    iconUrl: "icons/icon128.png",
    title,
    message,
    silent: true
  });
}

function startCapture(tabId, opts = {}) {
  // Collapse concurrent starts for the same tab onto one attempt.
  const inFlight = startsInFlight.get(tabId);
  if (inFlight) return inFlight;
  const attempt = doStartCapture(tabId, opts).finally(() => startsInFlight.delete(tabId));
  startsInFlight.set(tabId, attempt);
  return attempt;
}

async function doStartCapture(tabId, { auto = false, sourceOnly = false } = {}) {
  if (sessions.has(tabId)) {
    // Already running is the state the caller asked for — not an error.
    const s = sessions.get(tabId);
    return { ok: true, already: true, mode: s.mode, quality: s.quality };
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !/^https?:/.test(tab.url || "")) {
    return { ok: false, error: "Open the stream in a normal web tab first." };
  }
  if (auto && manualStops.get(tabId) === scpPageKey(tab.url)) {
    return { ok: false, error: "auto-start suppressed (stopped manually)", suppressed: true };
  }

  const settings = await scpLoadSettings();
  const session = {
    url: tab.url,
    title: tab.title || "",
    site: scpSiteFromUrl(tab.url),
    streamer: scpStreamerFromTab(tab.url, tab.title || "")
  };
  let res;
  try {
    await ensureOffscreenDocument();
    res = await openCapture(tabId, session, settings, sourceOnly);
  } catch (e) {
    res = { ok: false, error: e.message || String(e) };
  }
  if (!res.ok) {
    // Nothing is registered until it runs, so a failed start leaves no trace.
    setTimeout(() => maybeCloseOffscreen().catch(() => {}), 0);
    return { ok: false, error: res.error };
  }
  sessions.set(tabId, { ...session, tabId, startedAt: res.startedAt, mode: res.mode, quality: res.quality, status: "recording" });
  manualStops.delete(tabId);
  await Promise.all([persistSessions(), persistManualStops()]);
  // Chrome's Memory Saver would otherwise unload a recorded tab in the
  // background, and its chat with it.
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
  updateBadge();
  return { ok: true, mode: res.mode, quality: res.quality };
}

async function openCapture(tabId, session, settings, sourceOnly) {
  const urls = settings.captureMode === "tab" ? [] : playlistUrls(tabId);
  // Preferred: the broadcaster's original segments (no re-encode).
  let source = null;
  if (urls.length) {
    source = await toOffscreen({ type: "start-source-capture", tabId, playlistUrls: urls, settings, session });
    if (source.ok) return source;
  }
  // Source mode was requested explicitly but is unavailable — say so rather
  // than silently downgrading the quality the user asked for.
  if (settings.captureMode === "source" || sourceOnly) {
    const why = source ? source.error : "no stream playlist seen on this tab yet — start playback, then try again";
    return { ok: false, error: `Source-quality capture unavailable: ${why}` };
  }
  // Universal fallback: record what the tab shows, cropped to the player.
  await toOffscreen({ type: "forget-rect", tabId });
  await injectVideoLocator(tabId);
  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (e) {
    throw new Error(/not been invoked|activeTab/i.test(e.message)
      ? "Chrome only allows recording a tab after you click the StreamClip icon on that tab. Open the stream's tab and click it there."
      : e.message);
  }
  return toOffscreen({ type: "start-capture", tabId, streamId, settings, session });
}

async function stopCapture(tabId, { byUser = false } = {}) {
  if (byUser) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab) manualStops.set(tabId, scpPageKey(tab.url));
    await persistManualStops();
  }
  if (!sessions.has(tabId)) return { ok: true };
  const settings = await scpLoadSettings();
  // With automation on, whatever has not been saved yet is saved now.
  await toOffscreen({ type: "stop-capture", tabId, flushAuto: settings.autoClipEnabled });
  await forgetSession(tabId);
  return { ok: true };
}

async function forgetSession(tabId) {
  sessions.delete(tabId);
  await persistSessions();
  updateBadge();
  chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
  await maybeCloseOffscreen();
}

async function requestClip(tabId, durationSeconds, { auto = false } = {}) {
  const session = sessions.get(tabId);
  if (!session) return { ok: false, error: "This tab isn't being monitored." };
  const settings = await scpLoadSettings();
  // Clip length is bounded by the buffer only when the buffer is bounded.
  // Assembly is limited by what actually exists either way.
  const cap = scpBufferSeconds(settings) || Infinity;
  const dur = Math.max(5, Math.min(cap, Math.round(durationSeconds || settings.defaultClipSeconds)));
  const res = await toOffscreen({
    type: "make-clip",
    tabId,
    durationSeconds: dur,
    postRollSeconds: settings.postRollSeconds,
    auto
  });
  return res.ok ? res : { ok: false, error: res.error || "Clip failed." };
}

async function clipAll(durationSeconds) {
  const ids = [...sessions.keys()];
  const results = await Promise.all(ids.map(id => requestClip(id, durationSeconds)));
  return { ok: true, count: results.filter(r => r.ok).length, total: ids.length };
}

// ---------------------------------------------------------------- automation

function autoClipIntervalMs(settings) {
  return scpAutoClipSeconds(settings) * 1000;
}

async function runAutoClips() {
  const settings = await scpLoadSettings();
  if (!settings.autoClipEnabled || sessions.size === 0) return;
  const interval = autoClipIntervalMs(settings);
  const now = Date.now();
  let changed = false;
  for (const session of sessions.values()) {
    const last = session.lastAutoClipAt || session.startedAt;
    // Alarms tick once a minute; a few seconds of slack keeps the cadence
    // from slipping a whole minute each round.
    if (now - last < interval - 5000) continue;
    session.lastAutoClipAt = now;
    changed = true;
    requestClip(session.tabId, 0, { auto: true }).catch(() => {});
  }
  if (changed) await persistSessions();
}

chrome.alarms.get(AUTO_CLIP_ALARM).then(existing => {
  if (!existing) chrome.alarms.create(AUTO_CLIP_ALARM, { periodInMinutes: 1 });
});
chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== AUTO_CLIP_ALARM) return;
  await hydrate();
  await runAutoClips();
});

// ------------------------------------------------------------------ delivery

// History writes are serialized: a Drive progress update and a finished
// download can land together, and read-modify-write would drop one of them.
let historyQueue = Promise.resolve();

function mutateHistory(mutate) {
  historyQueue = historyQueue
    .then(async () => {
      const { clipHistory = [] } = await chrome.storage.local.get("clipHistory");
      mutate(clipHistory);
      if (clipHistory.length > HISTORY_LIMIT) clipHistory.length = HISTORY_LIMIT;
      await chrome.storage.local.set({ clipHistory });
    })
    .catch(() => {});
  return historyQueue;
}

function patchClip(clipId, patch) {
  return mutateHistory(list => {
    const entry = list.find(c => c.clipId === clipId);
    if (entry) Object.assign(entry, patch);
  });
}

async function findClip(clipId) {
  await historyQueue;
  const { clipHistory = [] } = await chrome.storage.local.get("clipHistory");
  return clipHistory.find(c => c.clipId === clipId) || null;
}

function releaseClipUrl(url) {
  return toOffscreen({ type: "release-url", url });
}

async function persistPendingDownloads() {
  await chrome.storage.session.set({ pendingDownloads: Object.fromEntries(pendingDownloads) });
}

async function startLocalDownload(clipId, url, filename, saveAs) {
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename,
      saveAs: !!saveAs,
      conflictAction: "uniquify"
    });
    pendingDownloads.set(downloadId, { url, clipId });
    await persistPendingDownloads();
    await patchClip(clipId, { downloadId, local: "saving" });
    return downloadId;
  } catch (e) {
    await patchClip(clipId, { local: "failed", localError: e.message || String(e) });
    await releaseClipUrl(url);
    return null;
  }
}

// A finished clip is delivered to each enabled destination. The offscreen
// document keeps the blob alive until every one of them has finished.
async function handleClipReady(msg) {
  // msg: { tabId, session, url (blob), lengthSeconds, sizeBytes, extension, endedAt, auto }
  // The session travels with the clip, so one finished after its capture has
  // ended is still named after the right streamer.
  const session = msg.session || {};
  const current = sessions.get(msg.tabId);
  if (current && msg.auto && msg.kind !== "highlight") {
    current.lastAutoClipAt = Date.now(); // saved early when the buffer filled up
    await persistSessions();
  }
  const settings = await scpLoadSettings();
  const isHighlight = msg.kind === "highlight";
  let filename = scpBuildFileName(settings.fileNameTemplate, {
    site: session.site,
    streamer: session.streamer,
    title: current && current.url === session.url ? current.title : session.title,
    lengthSeconds: msg.lengthSeconds,
    extension: msg.extension,
    timestamp: msg.endedAt || Date.now()
  });
  if (isHighlight) {
    // Highlights get their own folder, and their score in the name, so the
    // best moments of a session are one sorted listing away.
    const parts = filename.split("/");
    const base = parts.pop();
    const dot = base.lastIndexOf(".");
    // Plain text only: Chrome's downloads API rejects names with symbols such as ★.
    const score = msg.highlight && msg.highlight.score ? ` (highlight ${msg.highlight.score})` : " (highlight)";
    filename = [...parts, "Highlights", `${base.slice(0, dot)}${score}${base.slice(dot)}`].join("/");
  }

  const drive = await scpDriveStatus();
  const wantDrive = settings.driveEnabled && drive.connected && drive.hasClientId;
  // Never let a clip go nowhere: without a usable Drive, save it locally.
  const wantLocal = settings.saveLocally || !wantDrive;
  const clipId = crypto.randomUUID();

  // The shorts engine is an extra, never the only destination: a clip is
  // always also saved locally or to Drive above.
  const engineEligible = settings.shortsEngine !== "off" &&
    (settings.shortsEngineScope === "all" || isHighlight);
  const wantEngine = engineEligible && settings.shortsRightsConfirmed;

  await toOffscreen({
    type: "hold-url",
    url: msg.url,
    holds: (wantLocal ? 1 : 0) + (wantDrive ? 1 : 0) + (wantEngine ? 1 : 0)
  });

  await mutateHistory(list => {
    list.unshift({
      clipId,
      filename,
      site: session.site || "Stream",
      streamer: session.streamer || "stream",
      lengthSeconds: msg.lengthSeconds,
      sizeBytes: msg.sizeBytes,
      adSecondsRemoved: msg.adSecondsRemoved || 0,
      auto: !!msg.auto,
      kind: isHighlight ? "highlight" : msg.auto ? "auto" : "manual",
      highlightScore: isHighlight && msg.highlight ? msg.highlight.score : null,
      engine: wantEngine ? "sending" : engineEligible ? "failed" : "off",
      engineName: settings.shortsEngine,
      engineError: engineEligible && !wantEngine ? "Confirm you have the rights to the content in the dashboard first." : "",
      time: Date.now(),
      local: wantLocal ? "saving" : "off",
      drive: wantDrive ? "uploading" : settings.driveEnabled ? "failed" : "off",
      driveProgress: 0,
      driveError: settings.driveEnabled && !wantDrive ? "Google Drive is not connected." : ""
    });
  });

  let downloadId = null;
  if (wantLocal) {
    downloadId = await startLocalDownload(clipId, msg.url, filename, settings.askWhereToSave && !msg.auto);
  }
  if (wantDrive) {
    const folderPath = [settings.driveFolderName];
    if (settings.driveFolderPerStreamer) {
      folderPath.push(scpSanitizeFileComponent(session.streamer || "stream"));
    }
    await toOffscreen({
      type: "drive-upload",
      url: msg.url,
      clipId,
      name: filename.split("/").pop(),
      folderPath
    });
  }

  if (wantEngine) {
    const { shortsEngineKey = "" } = await chrome.storage.local.get("shortsEngineKey");
    await toOffscreen({
      type: "engine-upload",
      url: msg.url,
      clipId,
      engine: settings.shortsEngine,
      base: settings.shortsEngineUrl,
      key: shortsEngineKey,
      filename: filename.split("/").pop(),
      clipLength: settings.shortsClipLength,
      title: `${session.streamer || "Stream"}${isHighlight ? " highlight" : ""}`
    });
  }

  // Automatic clips stay quiet unless the user asked to hear about them.
  // A highlight is worth a notification when manual clips are.
  const shouldNotify = isHighlight
    ? settings.notifyOnAutoClip || settings.notifyOnClipSaved
    : msg.auto ? settings.notifyOnAutoClip : settings.notifyOnClipSaved;
  if (shouldNotify) {
    const mb = (msg.sizeBytes / (1024 * 1024)).toFixed(1);
    notify(
      downloadId != null ? `clip-${downloadId}` : `clipd-${clipId}`,
      isHighlight ? `Highlight saved${msg.highlight ? ` ★${msg.highlight.score}` : ""}` : msg.auto ? "Auto-clip saved" : "Clip saved",
      `${session.streamer || "Stream"} — ${scpFormatDuration(msg.lengthSeconds)} (${mb} MB)` +
        (wantDrive ? " · uploading to Drive" : "") +
        (wantEngine ? ` · sending to ${SCP_SHORTS_ENGINES[settings.shortsEngine].name}` : "")
    );
  }
}

async function handleEngineDone(msg) {
  if (msg.ok) {
    await patchClip(msg.clipId, { engine: "sent", engineJobId: msg.jobId || "", engineError: "" });
  } else {
    await patchClip(msg.clipId, { engine: "failed", engineError: msg.error || "Could not send the clip." });
    const settings = await scpLoadSettings();
    if (settings.notifyOnCaptureError) {
      const name = (SCP_SHORTS_ENGINES[msg.engine] || {}).name || "Shorts engine";
      notify(`engine-${msg.clipId}`, `${name}: clip not sent`, msg.error || "Could not send the clip.");
    }
  }
  await maybeCloseOffscreen();
}

// Reachability check from the dashboard. Both engines are FastAPI apps and
// serve /docs; any HTTP answer at all means the address is right.
async function testShortsEngine() {
  const settings = await scpLoadSettings();
  if (settings.shortsEngine === "off") return { ok: false, error: "Pick an engine first." };
  const name = SCP_SHORTS_ENGINES[settings.shortsEngine].name;
  try {
    const res = await fetch(`${settings.shortsEngineUrl}/docs`, { method: "GET", cache: "no-store" });
    return res.ok
      ? { ok: true, message: `${name} is reachable at ${settings.shortsEngineUrl}.` }
      : { ok: false, error: `${settings.shortsEngineUrl} answered HTTP ${res.status} — is that the ${name} backend (API port, usually 8000)?` };
  } catch {
    return { ok: false, error: `Nothing answered at ${settings.shortsEngineUrl}. Start ${name} (docker compose up -d) and check the address.` };
  }
}

async function handleDriveDone(msg) {
  if (msg.ok) {
    await patchClip(msg.clipId, {
      drive: "uploaded",
      driveProgress: 1,
      driveFileId: msg.id || "",
      driveLink: msg.webViewLink || "",
      driveError: ""
    });
    await maybeCloseOffscreen();
    return;
  }

  const entry = await findClip(msg.clipId);
  await patchClip(msg.clipId, { drive: "failed", driveError: msg.error || "Upload failed." });
  if (msg.url) {
    if (entry && entry.local === "off") {
      // The upload was this clip's only destination. Save it locally instead
      // of losing it; the blob's remaining hold is released when that ends.
      await startLocalDownload(msg.clipId, msg.url, entry.filename, false);
    } else {
      await releaseClipUrl(msg.url);
    }
  }
  const settings = await scpLoadSettings();
  if (settings.notifyOnCaptureError) {
    notify(
      `drive-${msg.clipId}`,
      "Google Drive upload failed",
      `${msg.error || "Upload failed."}${entry && entry.local === "off" ? " The clip was saved to Downloads instead." : ""}`
    );
  }
}

// Clicking a "Clip saved" notification reveals the file; anything else opens
// the dashboard's clip library.
chrome.notifications.onClicked.addListener(id => {
  const m = /^clip-(\d+)$/.exec(id);
  if (m) chrome.downloads.show(Number(m[1]));
  else chrome.tabs.create({ url: chrome.runtime.getURL("dashboard/dashboard.html#library") });
  chrome.notifications.clear(id);
});

chrome.downloads.onChanged.addListener(async delta => {
  const state = delta.state && delta.state.current;
  if (state !== "complete" && state !== "interrupted") return;
  await hydrate();
  const info = pendingDownloads.get(delta.id);
  if (!info) return;
  pendingDownloads.delete(delta.id);
  await persistPendingDownloads();
  await patchClip(info.clipId, { local: state === "complete" ? "saved" : "failed" });
  await releaseClipUrl(info.url);
  await maybeCloseOffscreen();
});

async function handleCaptureEnded(msg) {
  // The recorder reports a capture that ended on its own (stream over, tab
  // closed, connection lost). Its footage has already been saved.
  await forgetSession(msg.tabId);
  // If the page is still playing, look again soon: the stream may be back.
  autoMonitorAfter.set(msg.tabId, Date.now() + 15_000);
  const settings = await scpLoadSettings();
  if (msg.error && settings.notifyOnCaptureError) {
    notify(`capend-${msg.tabId}-${Date.now()}`, "Stream capture stopped",
      `${(msg.session && msg.session.streamer) || "Stream"}: ${msg.error}`);
  }
}

async function handleClipFailed(msg) {
  const settings = await scpLoadSettings();
  if (settings.notifyOnCaptureError) {
    notify(`clipfail-${Date.now()}`, "Clip could not be saved", `${(msg.session && msg.session.streamer) || "Stream"}: ${msg.error}`);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== "background") return;
  (async () => {
    await hydrate();
    switch (msg.type) {
      case "drive-token":
        // From the offscreen uploader. Never interactive: uploads run unattended.
        sendResponse({ ok: true, token: await scpDriveToken({ force: !!msg.force }) });
        break;
      case "drive-progress":
        await patchClip(msg.clipId, { driveProgress: msg.fraction });
        sendResponse({ ok: true });
        break;
      case "chat-signal": {
        // From the chat reader on a stream page (or YouTube's chat frame).
        // Only monitored streams are analysed; everything else is dropped.
        const tabId = sender && sender.tab && sender.tab.id;
        if (tabId != null && sessions.has(tabId)) {
          const settings = await scpLoadSettings();
          if (settings.highlightEnabled) {
            await toOffscreen({ type: "chat-signal", tabId, samples: msg.samples, found: msg.found, site: msg.site });
          }
        }
        sendResponse({ ok: true });
        break;
      }
      case "engine-done":
        await handleEngineDone(msg);
        sendResponse({ ok: true });
        break;
      case "engine-test":
        sendResponse(await testShortsEngine());
        break;
      case "drive-done":
        await handleDriveDone(msg);
        sendResponse({ ok: true });
        break;
      case "drive-connect":
        sendResponse({ ok: true, account: await scpDriveConnect() });
        break;
      case "drive-disconnect":
        await scpDriveDisconnect();
        sendResponse({ ok: true });
        break;
      case "drive-status":
        sendResponse({ ok: true, status: await scpDriveStatus() });
        break;
      case "start-capture":
        sendResponse(await startCapture(msg.tabId, { auto: !!msg.auto }));
        break;
      case "stop-capture":
        sendResponse(await stopCapture(msg.tabId, { byUser: true }));
        break;
      case "make-clip":
        sendResponse(await requestClip(msg.tabId, msg.durationSeconds));
        break;
      case "clip-all":
        sendResponse(await clipAll(msg.durationSeconds));
        break;
      case "switch-quality": {
        const res = await toOffscreen({ type: "switch-quality", tabId: msg.tabId, url: msg.url });
        const session = sessions.get(msg.tabId);
        if (res.ok && session) {
          session.quality = res.quality;
          await persistSessions();
        }
        sendResponse(res);
        break;
      }
      case "get-sessions": {
        const list = await Promise.all(
          [...sessions.values()].map(async s => {
            const res = await toOffscreen({ type: "get-stats", tabId: s.tabId });
            return { ...s, stats: res.ok ? res.stats : null };
          })
        );
        const settings = await scpLoadSettings();
        const interval = autoClipIntervalMs(settings);
        for (const s of list) {
          s.autoNextAt = settings.autoClipEnabled
            ? (s.lastAutoClipAt || s.startedAt) + interval
            : null;
        }
        sendResponse({ ok: true, sessions: list });
        break;
      }
      case "clip-ready":
        await handleClipReady(msg);
        sendResponse({ ok: true });
        break;
      case "clip-failed":
        await handleClipFailed(msg);
        sendResponse({ ok: true });
        break;
      case "disk-low":
        notify(`disk-${Date.now()}`, "Disk almost full",
          "StreamClip is now dropping the oldest unsaved footage to make room. Free some disk space to keep whole streams.");
        sendResponse({ ok: true });
        break;
      case "playlist-urls":
        sendResponse({ ok: true, urls: playlistUrls(msg.tabId) });
        break;
      case "offscreen-idle":
        await maybeCloseOffscreen();
        sendResponse({ ok: true });
        break;
      case "capture-ended":
        await handleCaptureEnded(msg);
        sendResponse({ ok: true });
        break;
      case "video-rect": {
        // From the injected locator in a stream tab. Forward the geometry to
        // the capture engine, which owns the crop.
        const tabId = sender && sender.tab && sender.tab.id;
        if (tabId != null) {
          const { type, target, ...geometry } = msg;
          await toOffscreen({ type: "video-rect", tabId, geometry });
        }
        sendResponse({ ok: true });
        break;
      }
      default:
        sendResponse({ ok: false, error: `Unknown message: ${msg.type}` });
    }
  })().catch(e => {
    // An exception must still answer the caller, or its promise never settles.
    sendResponse({ ok: false, error: (e && e.message) || String(e) });
  });
  return true; // async response
});

// Buffer length and memory cap now apply to captures already running, so
// raising them takes effect immediately instead of only on the next start.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "sync" || !changes.settings) return;
  const settings = scpNormalizeSettings(changes.settings.newValue);
  await hydrate();
  await toOffscreen({ type: "update-settings", settings });
  await persistSessions(); // re-applies "keep awake"
});

// Keyboard shortcuts.
chrome.commands.onCommand.addListener(async command => {
  await hydrate();
  const settings = await scpLoadSettings();
  if (command === "open-dashboard") {
    await chrome.tabs.create({ url: chrome.runtime.getURL("dashboard/dashboard.html") });
    return;
  }
  // A shortcut has no window to report in, so problems become notifications.
  const report = (title, res) => {
    if (res && !res.ok) notify(`cmd-${Date.now()}`, title, res.error || "Something went wrong.");
  };
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (command === "toggle-monitor") {
    if (!tab) return;
    if (sessions.has(tab.id)) await stopCapture(tab.id, { byUser: true });
    else report("Could not start monitoring", await startCapture(tab.id));
    return;
  }
  if (sessions.size === 0) {
    report("Nothing to clip", { ok: false, error: "No stream is being monitored. Open a live stream first." });
  } else if (command === "clip-active-tab" && tab && sessions.has(tab.id)) {
    report("Clip not saved", await requestClip(tab.id, settings.defaultClipSeconds));
  } else {
    // Not on a monitored tab (e.g. you're editing in another window), or
    // asked for all of them — clip everything.
    const res = await clipAll(settings.defaultClipSeconds);
    if (res.count === 0) report("Clip not saved", { ok: false, error: "The buffers are still filling — try again in a moment." });
  }
});

const lastPage = new Map(); // tabId -> page its playlists belong to

// Keep session titles fresh and drop sessions whose tabs disappear.
chrome.tabs.onRemoved.addListener(async tabId => {
  await hydrate();
  manualStops.delete(tabId);
  playlistsByTab.delete(tabId);
  autoMonitorAfter.delete(tabId);
  lastPage.delete(tabId);
  await Promise.all([persistManualStops(), persistPlaylists()]);
  await stopCapture(tabId);
});
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url && !changeInfo.title) return;
  await hydrate();
  if (changeInfo.url) {
    const key = scpPageKey(changeInfo.url);
    const s = sessions.get(tabId);
    if (s && scpPageKey(s.url) !== key) {
      // A different page in the same tab (e.g. clicking through to another
      // channel). Source capture does not depend on the tab, so it would keep
      // buffering the previous stream forever — stop it, saving what is left.
      await stopCapture(tabId);
    }
    if (lastPage.get(tabId) !== key && !sessions.has(tabId)) {
      lastPage.set(tabId, key);
      autoMonitorAfter.delete(tabId);
      movePlaylists(tabId, changeInfo.url);
      await persistPlaylists();
      if (playlistsByTab.has(tabId)) maybeAutoMonitor(tabId).catch(() => {});
    }
  }
  const current = sessions.get(tabId);
  if (current && changeInfo.title) {
    current.title = changeInfo.title;
    await persistSessions();
  }
});

updateBadge();

// First run: open the dashboard so the user sees what is already switched on.
// After an install or update, stream pages that were already open have no
// working chat reader (or an orphaned old one): give them a fresh one.
chrome.runtime.onInstalled.addListener(details => {
  if (details.reason === "install") {
    chrome.tabs.create({ url: chrome.runtime.getURL("dashboard/dashboard.html#live") });
  }
  const [{ js: files }] = chrome.runtime.getManifest().content_scripts;
  chrome.tabs.query({ url: ["*://*.twitch.tv/*", "*://*.kick.com/*", "*://www.youtube.com/*"] }).then(tabs => {
    for (const tab of tabs) {
      // Reaches YouTube's chat frame too; the script leaves other frames alone.
      chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files }).catch(() => {});
    }
  });
});
