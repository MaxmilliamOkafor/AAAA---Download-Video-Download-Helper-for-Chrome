// Source-quality rolling buffer.
//
// Instead of re-encoding rendered pixels, this follows the stream's own HLS
// media playlist and keeps the most recent *original* segments. A clip is
// those segments rewrapped as one MP4 — the broadcaster's own samples, with
// no decode/encode round trip, so quality equals the broadcast.
//
// It buffers the best rendition the stream offers (subject to the user's
// cap), so you can watch at 720p and still clip at 1080p60 source.
//
// Built for unattended recording: every request has a time limit, segments
// are kept strictly in order, and a lost connection is retried for minutes,
// including through a fresh playlist address, before the capture is given up.

const SCP_HLS_TIMING = {
  playlistTimeoutMs: 10_000,
  segmentTimeoutMs: 30_000,
  segmentAttempts: 3,      // then the segment is left out and its gap closed
  retryMs: [1000, 2000, 4000, 8000, 15_000],
  refreshAfter: 2,         // failures in a row before asking for a new address
  giveUpMs: 180_000,       // no new footage for this long ends the capture
  minPollMs: 1000
};

class ScpHlsBuffer {
  // onEnd(message)      capture is over; awaited before the buffer is cleared
  // refreshUrls()       current playlist addresses for this tab, best first
  // isProtected(segment) footage that must not be dropped yet
  // onPressure()        limits reached while protected footage is in the way
  constructor({ tabId, playlistUrl, settings, onEnd, refreshUrls, isProtected, onPressure, timing, store }) {
    this.tabId = tabId;
    this.playlistUrl = playlistUrl;
    this.settings = settings;
    this.onEnd = onEnd || (() => {});
    this.refreshUrls = refreshUrls || (async () => []);
    this.isProtected = isProtected || (() => false);
    this.onPressure = onPressure || (() => {});
    this.store = store || { put: async blob => blob, drop() {} };
    this.timing = { ...SCP_HLS_TIMING, ...timing };

    this.mediaUrl = null;      // rendition playlist being followed
    this.variant = null;       // chosen rendition metadata
    this.variants = [];        // every rendition the stream offers, best first
    this.container = "ts";     // ts | mp4, as the stream delivers it
    this.inits = new Map();    // init segment url -> Uint8Array, for fMP4
    this.startedAt = Date.now();
    this.stopped = false;
    this.run = 0;              // bumped to retire the running poll loop
    this.wake = null;          // cuts the current wait short
    this.adSegmentsSkipped = 0;
    this.adSecondsSkipped = 0;
    this.inAdBreak = false;
    this.reconnecting = false;
    this.reconnects = 0;
    this.count = 0;            // numbers footage in arrival order, never reused
    this.#clear();
  }

  #clear() {
    for (const s of this.segments || []) this.store.drop(s.bytes);
    this.segments = [];        // [{ n, seq, duration, t, bytes: Blob, init, discontinuity }]
    this.bytes = 0;
    this.seconds = 0;
    this.lastSeq = null;       // newest sequence number dealt with
    this.broken = false;       // footage is missing before the next segment
    this.attempts = 0;         // tries at the segment currently wanted
    this.lastProgress = Date.now();
  }

  async start() {
    await this.#open(this.playlistUrl);
    await this.#poll(this.run); // first segment now, so failures surface here
    this.#loop(++this.run);
    return { variant: this.variant, mediaUrl: this.mediaUrl };
  }

  // Resolves a playlist address to the rendition to follow.
  async #open(url, preferred = null) {
    const text = await this.#fetch(url, "text", this.timing.playlistTimeoutMs);
    if (!/^#EXTM3U/.test(text.trimStart())) throw new Error("That address is not a stream playlist.");
    if (!scpIsMasterPlaylist(text)) {
      this.mediaUrl = url;
      return;
    }
    const variants = scpParseMasterPlaylist(text, url);
    const same = preferred && variants.find(v => v.height === preferred.height &&
      Math.round(v.frameRate) === Math.round(preferred.frameRate));
    const variant = same || scpPickVariant(variants, this.settings.sourceHeightCap || 0);
    if (!variant) throw new Error("No playable renditions in the stream playlist.");
    if (variant.separateAudio) throw new Error("This stream sends its sound separately, which source capture can't join.");
    this.variants = variants.filter(v => !v.separateAudio);
    this.variant = variant;
    this.mediaUrl = variant.url;
  }

  // Switches which rendition is buffered. Footage at two resolutions cannot
  // share one file, so the buffer restarts empty at the new quality.
  async switchTo(url) {
    const next = this.variants.find(v => v.url === url);
    if (!next) throw new Error("That quality is not offered by this stream.");
    const run = ++this.run; // retires the loop following the old rendition
    if (this.wake) this.wake();
    this.variant = next;
    this.mediaUrl = url;
    this.#clear();
    this.startedAt = Date.now();
    await this.#poll(run).catch(() => { /* the loop retries */ });
    if (run === this.run) this.#loop(run);
    return { quality: this.#label(next) };
  }

  #label(v) {
    if (!v) return "source";
    const fps = v.frameRate ? Math.round(v.frameRate) : 0;
    return `${v.height}p${fps > 30 ? fps : ""}`;
  }

  stop() {
    this.stopped = true;
    this.run++;
    if (this.wake) this.wake();
    this.#clear();
  }

  stats() {
    const v = this.variant;
    return {
      mode: "source",
      bufferedSeconds: Math.round(this.seconds),
      maxBufferSeconds: scpBufferSeconds(this.settings), // 0 = unlimited
      bufferedBytes: this.bytes,
      startedAt: this.startedAt,
      quality: this.#label(v),
      width: v ? v.width : 0,
      height: v ? v.height : 0,
      frameRate: v && v.frameRate ? Math.round(v.frameRate) : 0,
      codec: v ? scpCodecLabel(v.codecs) : "",
      container: this.settings.outputFormat !== "original" ? "mp4" : this.container,
      adSegmentsSkipped: this.adSegmentsSkipped,
      adSecondsExcluded: Math.round(this.adSecondsSkipped),
      inAdBreak: this.inAdBreak,
      reconnecting: this.reconnecting,
      reconnects: this.reconnects,
      // Everything the stream offers, so the popup can present a real picker.
      currentUrl: this.mediaUrl,
      variants: this.variants.map(x => ({
        url: x.url,
        label: this.#label(x),
        height: x.height,
        frameRate: x.frameRate ? Math.round(x.frameRate) : 0,
        bandwidthMbps: x.bandwidth ? x.bandwidth / 1e6 : 0,
        codec: scpCodecLabel(x.codecs)
      })),
      // What is really arriving, once there is enough of it to measure.
      bitrateMbps: this.seconds >= 4 ? (this.bytes * 8) / this.seconds / 1e6
        : v && v.bandwidth ? v.bandwidth / 1e6 : 0,
      segmentCount: this.segments.length
    };
  }

  // Which segments a clip covers.
  //   { durationSeconds }  -> the trailing N seconds (manual clips)
  //   { since, until }     -> segments that arrived in that time window
  select({ durationSeconds = 0, since = null, until = null } = {}) {
    if (since != null) {
      const end = until != null ? until : Infinity;
      return this.segments.filter(s => s.t >= since && s.t < end);
    }
    let total = 0;
    let from = this.segments.length;
    while (from > 0 && total < durationSeconds) total += this.segments[--from].duration;
    return this.segments.slice(from);
  }

  // Footage from number n on that automation may save now. Every segment opens
  // on a keyframe, so a clip can end after any of them.
  selectFrom(n) {
    return this.segments.filter(s => s.n >= n);
  }

  // Nothing is held back in this mode: what has arrived is complete.
  async settle() {}
  async finalize() {}

  // Builds the clip's files: [{ blob, lengthSeconds, extension }]. One file,
  // unless the broadcast changed resolution within the clip.
  async makeClip(request, { openExport = null, onProgress = null } = {}) {
    const selected = Array.isArray(request) ? request : this.select(request);
    if (selected.length === 0) {
      throw new Error("Source buffer is still filling — try again in a few seconds.");
    }
    if (this.settings.outputFormat !== "original") {
      try {
        const files = await scpSegmentsToMp4(selected.map(s => ({ ...s, blob: s.bytes })), { openExport, onProgress });
        return files.map(f => ({ blob: f.blob, lengthSeconds: Math.round(f.durationSeconds), extension: "mp4", discard: f.discard }));
      } catch (e) {
        if (/copy-protected/.test(e.message)) throw e;
        // Never lose a clip to a container problem: fall back to the original.
        console.warn("StreamClip: MP4 conversion failed, saving the original instead:", e.message);
      }
    }
    const isMp4 = !!selected[0].init;
    const parts = [];
    let init = null;
    for (const s of selected) {
      // fMP4 needs its init segment first or the file is undecodable.
      if (s.init && s.init !== init) { parts.push(s.init); init = s.init; }
      parts.push(s.bytes);
    }
    // The buffer may drop its files while this one is being delivered.
    const disk = openExport && await openExport();
    if (disk) for (const part of parts.splice(0)) await disk.write(part);
    if (disk) parts.push(await disk.close());
    return [{
      discard: disk ? disk.discard : null,
      blob: new Blob(parts, { type: isMp4 ? "video/mp4" : "video/mp2t" }),
      lengthSeconds: Math.round(selected.reduce((a, s) => a + s.duration, 0)),
      extension: isMp4 ? "mp4" : "ts"
    }];
  }

  // -------------------------------------------------------------- following

  #sleep(ms) {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => { clearTimeout(timer); resolve(); };
    });
  }

  async #loop(run) {
    let failures = 0;
    while (run === this.run) {
      // Poll at about half the segment duration so no segment is missed.
      const wait = failures
        ? this.timing.retryMs[Math.min(failures, this.timing.retryMs.length) - 1]
        : Math.max(this.timing.minPollMs, (this.targetDuration || 2) * 500);
      await this.#sleep(wait);
      if (run !== this.run) return;

      let error = null;
      try {
        if (failures >= this.timing.refreshAfter) await this.#reconnect();
        const ended = await this.#poll(run);
        if (run !== this.run) return;
        if (ended) { await this.#finish("The stream ended."); return; }
        failures = 0;
        this.reconnecting = false;
      } catch (e) {
        if (run !== this.run) return;
        error = e;
        failures++;
        this.broken = true;
        if (failures >= this.timing.refreshAfter) this.reconnecting = true;
      }
      // Also covers a playlist that still answers but has stopped moving.
      if (Date.now() - this.lastProgress > this.timing.giveUpMs) {
        await this.#finish(error ? `Lost the source stream (${error.message}).` : "The stream stopped sending video.");
        return;
      }
    }
  }

  async #finish(message) {
    try { await this.onEnd(message); } catch { /* the owner reports its own errors */ }
    this.stop();
  }

  // The rendition address may have expired or moved: go back to the playlist
  // we started from, then to whatever the page's own player uses now.
  async #reconnect() {
    const urls = [this.playlistUrl, ...(await this.refreshUrls().catch(() => []))];
    let error = null;
    for (const url of new Set(urls)) {
      try {
        const before = this.mediaUrl;
        await this.#open(url, this.variant);
        if (this.mediaUrl !== before) {
          this.lastSeq = null; // another playlist may number its segments differently
          this.reconnects++;
        }
        return;
      } catch (e) { error = e; }
    }
    if (error) throw error;
  }

  // One look at the playlist. Resolves to true when the stream has ended.
  async #poll(run) {
    const text = await this.#fetch(this.mediaUrl, "text", this.timing.playlistTimeoutMs);
    if (run !== this.run) return false;
    const playlist = scpParseMediaPlaylist(text, this.mediaUrl);
    if (playlist.encrypted) throw new Error("This stream is encrypted and can't be saved from source.");
    const first = this.lastSeq == null && this.segments.length === 0;
    if (first && playlist.recording) throw new Error("This is a recording, not a live stream.");
    if (playlist.segments.length === 0 && first && !playlist.targetDuration) throw new Error("The stream playlist is empty.");
    this.targetDuration = playlist.targetDuration || this.targetDuration;
    this.inAdBreak = playlist.inAdBreak;

    const list = playlist.segments;
    const newest = list.length ? list[list.length - 1].seq : null;
    let fresh;
    if (this.lastSeq == null) {
      // The playlist already holds a full window. Fetching all of it at once
      // would burst tens of megabytes against the player and stutter the
      // stream, so begin at the live edge.
      fresh = list.slice(-1);
      this.broken = this.segments.length > 0;
    } else if (newest != null && newest < this.lastSeq - list.length - 5) {
      // Numbering went far backwards: the broadcaster's encoder restarted.
      // (A little backwards is only a CDN edge serving an older playlist.)
      fresh = list.slice(-1);
      this.broken = true;
    } else {
      fresh = list.filter(s => s.seq > this.lastSeq);
    }

    for (const seg of fresh) {
      // Advertising never enters the buffer, so it can never reach a clip.
      // Skipping the download also saves the bandwidth it would have cost.
      if (seg.isAd && this.settings.excludeAds !== false) {
        this.adSegmentsSkipped++;
        this.adSecondsSkipped += seg.duration;
        this.lastSeq = seg.seq;
        this.lastProgress = Date.now();
        this.broken = true;
        continue;
      }
      try {
        const init = seg.mapUrl ? await this.#init(seg.mapUrl) : null;
        const bytes = await this.store.put(await this.#fetch(seg.url, "blob", this.timing.segmentTimeoutMs));
        if (run !== this.run) { this.store.drop(bytes); return false; }
        this.container = init ? "mp4" : "ts";
        const duration = seg.duration || this.targetDuration || 2;
        this.segments.push({
          n: this.count++, seq: seg.seq, duration, t: Date.now(), bytes, init,
          discontinuity: seg.discontinuity || this.broken
        });
        this.bytes += bytes.size;
        this.seconds += duration;
        this.broken = false;
      } catch (e) {
        if (run !== this.run) return false;
        // Keep order: come back to this one before taking any newer segment.
        if (++this.attempts < this.timing.segmentAttempts) throw e;
        this.broken = true;
      }
      this.attempts = 0;
      this.lastSeq = seg.seq;
      this.lastProgress = Date.now();
    }
    this.#prune();
    return playlist.endList;
  }

  async #init(url) {
    if (!this.inits.has(url)) {
      const blob = await this.#fetch(url, "blob", this.timing.segmentTimeoutMs);
      this.inits.set(url, new Uint8Array(await blob.arrayBuffer()));
    }
    return this.inits.get(url);
  }

  // Drops the oldest footage once a limit is reached (0 means unlimited).
  // Footage automation has not saved yet is spared: the owner is told to save
  // it now, and only a buffer at twice its limits is cut regardless.
  #prune() {
    const maxSeconds = scpBufferSeconds(this.settings);
    const maxBytes = (this.settings.maxBufferMB || 0) * 1024 * 1024;
    const over = factor => (maxSeconds && this.seconds > maxSeconds * factor) || (maxBytes && this.bytes > maxBytes * factor);
    while (this.segments.length > 1 && over(1)) {
      if (this.isProtected(this.segments[0]) && !over(2)) {
        this.onPressure();
        return;
      }
      this.#dropOldest();
    }
  }

  #dropOldest() {
    const dropped = this.segments.shift();
    this.seconds -= dropped.duration;
    this.bytes -= dropped.bytes.size;
    this.store.drop(dropped.bytes);
  }

  // The disk is nearly full: gives back at least `bytes`, oldest first, but
  // nothing automation has yet to save. Returns how much was given back.
  makeRoom(bytes) {
    const before = this.bytes;
    while (this.segments.length > 1 && before - this.bytes < bytes && !this.isProtected(this.segments[0])) this.#dropOldest();
    return before - this.bytes;
  }

  // Segments are Blobs, which the browser can move to disk, so a buffer of
  // several hours does not have to fit in memory.
  async #fetch(url, as, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { credentials: "include", cache: "no-store", signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res[as]();
    } catch (e) {
      throw e && e.name === "AbortError" ? new Error("no answer from the stream server") : e;
    } finally {
      clearTimeout(timer);
    }
  }
}

if (typeof globalThis !== "undefined") globalThis.ScpHlsBuffer = ScpHlsBuffer;
if (typeof module !== "undefined" && module.exports) module.exports = { ScpHlsBuffer };
