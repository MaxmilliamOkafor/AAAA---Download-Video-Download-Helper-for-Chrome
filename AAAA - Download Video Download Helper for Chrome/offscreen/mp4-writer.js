// Writes ordinary MP4 files from fragmented ones, without re-encoding.
//
// Everything StreamClip captures reaches this module as fragmented MP4: HLS
// segments that already are fMP4, MPEG-TS segments after mux.js has rewrapped
// them, and the tab recorder's own output. Fragments are fine for streaming
// and poor as files: no overall index, an unknown duration, and timestamps
// that start wherever the broadcast happened to be. Editors and upload tools
// want a plain MP4, so this reads the samples out of the fragments and writes
// one: a complete sample index at the front, a real duration, a start at 0:00
// on a keyframe, and sound kept in step with picture through edit lists.
//
// Sample bytes are never touched, only pointed at. Media is held as Blobs, so
// a multi-gigabyte clip does not have to fit in memory.
//
// Pure apart from Blob, so it runs in Node tests as well.

const SCP_MP4_BATCH = 16 * 1024 * 1024; // coalesce small pieces into Blobs
const SCP_MP4_JUMP_SECONDS = 0.5;       // a larger timestamp step is a break

function* scpMp4Boxes(view, start, end) {
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) return;
      size = Number(view.getBigUint64(pos + 8));
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) return; // truncated or damaged
    yield {
      type: String.fromCharCode(view.getUint8(pos + 4), view.getUint8(pos + 5), view.getUint8(pos + 6), view.getUint8(pos + 7)),
      start: pos,
      body: pos + header,
      end: pos + size
    };
    pos += size;
  }
}

function scpMp4Child(view, box, type) {
  for (const child of scpMp4Boxes(view, box.body, box.end)) if (child.type === type) return child;
  return null;
}

function scpMp4View(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// Reads track setup from an init segment (ftyp + moov). Returns null when the
// bytes hold no moov. Throws for encrypted media, which cannot be saved.
function scpParseMp4Init(bytes) {
  const view = scpMp4View(bytes);
  const moov = scpMp4Child(view, { body: 0, end: bytes.byteLength }, "moov");
  if (!moov) return null;

  const defaults = new Map();
  const mvex = scpMp4Child(view, moov, "mvex");
  if (mvex) {
    for (const box of scpMp4Boxes(view, mvex.body, mvex.end)) {
      if (box.type !== "trex") continue;
      defaults.set(view.getUint32(box.body + 4), {
        duration: view.getUint32(box.body + 12),
        size: view.getUint32(box.body + 16),
        flags: view.getUint32(box.body + 20)
      });
    }
  }

  const tracks = [];
  for (const trak of scpMp4Boxes(view, moov.body, moov.end)) {
    if (trak.type !== "trak") continue;
    const tkhd = scpMp4Child(view, trak, "tkhd");
    const mdia = scpMp4Child(view, trak, "mdia");
    const mdhd = mdia && scpMp4Child(view, mdia, "mdhd");
    const hdlr = mdia && scpMp4Child(view, mdia, "hdlr");
    const minf = mdia && scpMp4Child(view, mdia, "minf");
    const stbl = minf && scpMp4Child(view, minf, "stbl");
    const stsd = stbl && scpMp4Child(view, stbl, "stsd");
    if (!tkhd || !mdhd || !hdlr || !stsd) continue;
    const handler = String.fromCharCode(...bytes.subarray(hdlr.body + 8, hdlr.body + 12));
    if (handler !== "vide" && handler !== "soun") continue;
    const entry = String.fromCharCode(...bytes.subarray(stsd.body + 12, stsd.body + 16));
    if (entry === "encv" || entry === "enca") throw new Error("This stream is copy-protected and cannot be saved.");
    const id = view.getUint32(tkhd.body + (view.getUint8(tkhd.body) === 1 ? 20 : 12));
    tracks.push({
      id,
      handler,
      codec: entry,
      timescale: view.getUint32(mdhd.body + (view.getUint8(mdhd.body) === 1 ? 20 : 12)),
      width: view.getUint32(tkhd.end - 8) / 65536,
      height: view.getUint32(tkhd.end - 4) / 65536,
      stsd: bytes.slice(stsd.start, stsd.end),
      defaults: defaults.get(id) || { duration: 0, size: 0, flags: 0 }
    });
  }
  if (tracks.length === 0) return null;
  // Two inits with the same signature can share one file.
  let hash = 2166136261;
  for (const t of tracks) {
    for (const b of t.stsd) hash = Math.imul(hash ^ b, 16777619);
    hash = Math.imul(hash ^ t.timescale ^ t.id, 16777619);
  }
  return { tracks, signature: `${tracks.map(t => t.codec).join("+")}:${hash >>> 0}` };
}

// Reads every sample run in fragment bytes (any number of moof + mdat pairs).
// Offsets are into `bytes`.
function scpParseMp4Fragments(bytes, init) {
  const view = scpMp4View(bytes);
  const runs = [];
  for (const moof of scpMp4Boxes(view, 0, bytes.byteLength)) {
    if (moof.type !== "moof") continue;
    for (const traf of scpMp4Boxes(view, moof.body, moof.end)) {
      if (traf.type !== "traf") continue;
      const tfhd = scpMp4Child(view, traf, "tfhd");
      if (!tfhd) continue;
      const flags = view.getUint32(tfhd.body) & 0xffffff;
      const track = init.tracks.find(t => t.id === view.getUint32(tfhd.body + 4));
      if (!track) continue;
      let p = tfhd.body + 8;
      let base = moof.start;
      if (flags & 0x1) { base = Number(view.getBigUint64(p)); p += 8; }
      if (flags & 0x2) p += 4;
      const def = { ...track.defaults };
      if (flags & 0x8) { def.duration = view.getUint32(p); p += 4; }
      if (flags & 0x10) { def.size = view.getUint32(p); p += 4; }
      if (flags & 0x20) { def.flags = view.getUint32(p); p += 4; }

      const tfdt = scpMp4Child(view, traf, "tfdt");
      let dts = !tfdt ? 0
        : view.getUint8(tfdt.body) === 1 ? Number(view.getBigUint64(tfdt.body + 4)) : view.getUint32(tfdt.body + 4);

      let next = null; // where a run without its own data offset continues
      for (const trun of scpMp4Boxes(view, traf.body, traf.end)) {
        if (trun.type !== "trun") continue;
        const version = view.getUint8(trun.body);
        const f = view.getUint32(trun.body) & 0xffffff;
        const count = view.getUint32(trun.body + 4);
        let q = trun.body + 8;
        let offset = next == null ? moof.end + 8 : next;
        if (f & 0x1) { offset = base + view.getInt32(q); q += 4; }
        let firstFlags = null;
        if (f & 0x4) { firstFlags = view.getUint32(q); q += 4; }
        const run = { track, dts, offset, size: 0, samples: [] };
        for (let i = 0; i < count; i++) {
          let { duration, size, flags: sampleFlags } = def;
          let cto = 0;
          if (f & 0x100) { duration = view.getUint32(q); q += 4; }
          if (f & 0x200) { size = view.getUint32(q); q += 4; }
          if (f & 0x400) { sampleFlags = view.getUint32(q); q += 4; }
          else if (i === 0 && firstFlags != null) sampleFlags = firstFlags;
          if (f & 0x800) { cto = version === 0 ? view.getUint32(q) : view.getInt32(q); q += 4; }
          run.samples.push({ dts, duration, size, cto, sync: !(sampleFlags & 0x10000) });
          dts += duration;
          run.size += size;
        }
        next = run.offset + run.size;
        if (run.samples.length && next <= bytes.byteLength) runs.push(run);
      }
    }
  }
  return runs;
}

// First and last presentation second covered by parsed runs, and whether the
// video in them opens on a keyframe.
function scpMp4Span(runs) {
  let start = Infinity;
  let end = -Infinity;
  let key = null;
  for (const run of runs) {
    const ts = run.track.timescale;
    const last = run.samples[run.samples.length - 1];
    start = Math.min(start, run.dts / ts);
    end = Math.max(end, (last.dts + last.duration) / ts);
    if (run.track.handler === "vide" && key === null) key = run.samples[0].sync;
  }
  return { start, end, key: key === true };
}

// ------------------------------------------------------------ box building

function scpU32(...values) {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => view.setUint32(i * 4, v >>> 0));
  return out;
}

function scpText(text) {
  return Uint8Array.from(text, c => c.charCodeAt(0));
}

function scpBox(type, ...parts) {
  const size = 8 + parts.reduce((a, p) => a + p.byteLength, 0);
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size);
  out.set(scpText(type), 4);
  let pos = 8;
  for (const part of parts) { out.set(part, pos); pos += part.byteLength; }
  return out;
}

const SCP_MATRIX = scpU32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

// [value, value, …] -> run-length (count, value) table, as stts/ctts want.
function scpRunLength(values) {
  const table = [];
  for (const v of values) {
    const n = table.length;
    if (n && table[n - 1] === v) table[n - 2] += 1;
    else table.push(1, v);
  }
  return table;
}

function scpU32Table(type, versionFlags, values, countDivisor = 1) {
  return scpBox(type, scpU32(versionFlags, values.length / countDivisor), scpU32Array(values));
}

function scpU32Array(values) {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) view.setUint32(i * 4, values[i] >>> 0);
  return out;
}

// ------------------------------------------------------------------ writer

// Feed pieces in playback order with add(), then finish(). Returns one file
// per codec setup: footage whose resolution or encoder settings changed
// midway cannot share a track, so it continues in a second file rather than
// producing one that breaks halfway.
//
// With openExport (see footage-store.js) media goes to disk as it arrives:
// call drain() after each add(). Without it everything stays in Blobs.
class ScpMp4Writer {
  constructor({ openExport = null } = {}) {
    this.openExport = openExport;
    this.files = [];
    this.file = null;
  }

  // bytes: fragment bytes. init: parsed init for them. blob: optional Blob
  // holding the same bytes, sliced instead of copying when given.
  // discontinuity: footage is missing before this piece.
  add(bytes, { init, blob = null, discontinuity = false }) {
    const runs = scpParseMp4Fragments(bytes, init);
    if (runs.length === 0) return false;
    if (!this.file || this.file.signature !== init.signature) this.#open(init);
    const file = this.file;

    // Seconds, on the piece's own clock.
    const span = scpMp4Span(runs);
    const expected = file.sourceEnd;
    const jumped = expected != null && Math.abs(span.start - expected) > SCP_MP4_JUMP_SECONDS;
    if (expected == null || discontinuity || jumped) {
      file.waitKey = file.tracks.some(t => t.handler === "vide");
      file.shift = null; // anchored below, once we know what the first kept sample is
    }
    file.sourceEnd = span.end;

    // After a break the picture must resume on a keyframe; sound from before
    // that keyframe would play over nothing, so it is dropped with it.
    let keepFrom = -Infinity;
    if (file.waitKey) {
      keepFrom = Infinity;
      for (const run of runs) {
        if (run.track.handler !== "vide") continue;
        const key = run.samples.find(s => s.sync);
        if (key) keepFrom = Math.min(keepFrom, key.dts / run.track.timescale);
      }
      if (keepFrom === Infinity) {
        // Sound-only pieces are kept when the file has no picture to wait for.
        return false;
      }
      file.waitKey = false;
    }
    if (file.shift == null) {
      const from = Math.max(keepFrom, span.start);
      const at = file.tracks.reduce((a, t) => Math.max(a, t.endDts / t.timescale), 0);
      file.shift = at - from;
    }

    for (const run of runs) {
      const track = file.tracks.find(t => t.id === run.track.id);
      const ts = track.timescale;
      let first = 0;
      let skipBytes = 0;
      while (first < run.samples.length && run.samples[first].dts / ts < keepFrom - 1e-6) {
        skipBytes += run.samples[first].size;
        first++;
      }
      if (first === run.samples.length) continue;

      const shift = Math.round(file.shift * ts);
      for (let i = first; i < run.samples.length; i++) {
        const s = run.samples[i];
        let dts = s.dts + shift;
        const n = track.sizes.length;
        if (n) {
          // Decode times are stored as steps, so each sample's step is
          // whatever reaches the next one. Never let time run backwards.
          dts = Math.max(dts, track.lastDts + 1);
          track.steps[n - 1] = dts - track.lastDts;
        } else {
          track.firstDts = dts;
          track.firstCto = s.cto;
        }
        if (s.sync) track.syncs.push(n + 1);
        track.sizes.push(s.size);
        track.steps.push(s.duration);
        track.ctos.push(s.cto);
        track.lastDts = dts;
        track.endDts = dts + s.duration;
        // With B-frames the last frame shown is not the last one decoded.
        track.endPts = Math.max(track.endPts, dts + s.cto + s.duration);
      }
      const from = run.offset + skipBytes;
      const size = run.size - skipBytes;
      track.chunks.push({ at: file.mediaBytes, samples: run.samples.length - first });
      file.mediaBytes += size;
      this.#store(file, blob ? blob.slice(from, from + size) : bytes.slice(from, from + size), size, !blob);
    }
    return true;
  }

  #open(init) {
    this.file = {
      signature: init.signature,
      sourceEnd: null,
      shift: null,
      waitKey: false,
      mediaBytes: 0,
      parts: [],
      batch: [],
      batchBytes: 0,
      tracks: init.tracks.map(t => ({
        id: t.id, handler: t.handler, timescale: t.timescale, width: t.width, height: t.height, stsd: t.stsd,
        sizes: [], steps: [], ctos: [], syncs: [], chunks: [],
        firstDts: 0, firstCto: 0, lastDts: 0, endDts: 0, endPts: 0
      }))
    };
    this.files.push(this.file);
  }

  // Copied bytes are batched into Blobs, which the browser may move to disk.
  #store(file, piece, size, copied) {
    file.batch.push(piece);
    if (copied || this.openExport) file.batchBytes += size;
    if (file.batchBytes >= SCP_MP4_BATCH) this.#flush(file);
  }

  #flush(file) {
    if (file.batch.length) file.parts.push(new Blob(file.batch));
    file.batch = [];
    file.batchBytes = 0;
  }

  // Moves finished batches to disk.
  async drain() {
    if (!this.openExport) return;
    for (const file of this.files) {
      if (file.parts.length === 0) continue;
      if (file.disk === undefined) file.disk = await this.openExport();
      if (!file.disk) continue;
      for (const part of file.parts.splice(0)) await file.disk.write(part);
    }
  }

  // Gives up: removes what was written so far.
  async discard() {
    for (const file of this.files) if (file.disk) await file.disk.discard();
  }

  // Returns [{ blob, durationSeconds, width, height, videoFrames, discard }].
  // discard() frees the disk space once the file has been delivered.
  async finish() {
    const out = [];
    for (const file of this.files) {
      this.#flush(file);
      await this.drain();
      const media = file.disk ? [await file.disk.close()] : file.parts;
      const tracks = file.tracks.filter(t => t.sizes.length > 0);
      if (tracks.length === 0) continue;

      const presentation = t => (t.firstDts + t.firstCto) / t.timescale;
      const zero = Math.min(...tracks.map(presentation));
      const seconds = Math.max(...tracks.map(t => t.endPts / t.timescale)) - zero;

      const ftyp = scpBox("ftyp", scpText("isom"), scpU32(0x200), scpText("isomiso2avc1mp41"));
      // Files beyond 4 GB need 64-bit sizes and offsets.
      const large = file.mediaBytes + ftyp.byteLength + 16 + this.#moov(tracks, zero, seconds, 0, true).byteLength > 0xffffffff;
      const mdatHeader = new Uint8Array(large ? 16 : 8);
      const mdatView = new DataView(mdatHeader.buffer);
      mdatHeader.set(scpText("mdat"), 4);
      if (large) {
        mdatView.setUint32(0, 1);
        mdatView.setBigUint64(8, BigInt(file.mediaBytes + 16));
      } else {
        mdatView.setUint32(0, file.mediaBytes + 8);
      }

      // The index sits before the media, so its own size decides the offsets
      // it contains. Its size does not depend on their values: build twice.
      const measure = this.#moov(tracks, zero, seconds, 0, large);
      const base = ftyp.byteLength + measure.byteLength + mdatHeader.byteLength;
      const moov = this.#moov(tracks, zero, seconds, base, large);

      const video = tracks.find(t => t.handler === "vide");
      out.push({
        blob: new Blob([ftyp, moov, mdatHeader, ...media], { type: "video/mp4" }),
        durationSeconds: seconds,
        width: video ? Math.round(video.width) : 0,
        height: video ? Math.round(video.height) : 0,
        videoFrames: video ? video.sizes.length : 0,
        discard: () => (file.disk ? file.disk.discard() : null)
      });
    }
    return out;
  }

  #moov(tracks, zero, seconds, base, large) {
    const movieScale = 1000;
    const total = Math.round(seconds * movieScale);
    const mvhd = scpBox("mvhd",
      scpU32(0, 0, 0, movieScale, total, 0x10000, 0x01000000, 0, 0), SCP_MATRIX,
      scpU32(0, 0, 0, 0, 0, 0, Math.max(...tracks.map((_, i) => i + 1)) + 1));

    const traks = tracks.map((t, index) => {
      const isVideo = t.handler === "vide";
      const mediaTicks = t.endDts - t.firstDts;
      const playMs = Math.round((t.endPts - t.firstDts - t.firstCto) / t.timescale * movieScale);
      const gapMs = Math.round(((t.firstDts + t.firstCto) / t.timescale - zero) * movieScale);

      const tkhd = scpBox("tkhd",
        scpU32(3, 0, 0, index + 1, 0, gapMs + playMs, 0, 0, 0, isVideo ? 0 : 0x01000000), SCP_MATRIX,
        scpU32(isVideo ? t.width * 65536 : 0, isVideo ? t.height * 65536 : 0));
      // Wait out the gap if this track starts later than the other, then play
      // from the first frame's presentation time.
      const edits = [];
      if (gapMs > 0) edits.push(gapMs, 0xffffffff, 0x10000);
      edits.push(playMs, Math.max(0, t.firstCto), 0x10000);
      const edts = scpBox("edts", scpU32Table("elst", 0, edits, 3));

      const longDuration = mediaTicks > 0xffffffff;
      const mdhd = longDuration
        ? scpBox("mdhd", scpU32(0x01000000, 0, 0, 0, 0, t.timescale, Math.floor(mediaTicks / 2 ** 32), mediaTicks % 2 ** 32, 0x55c40000))
        : scpBox("mdhd", scpU32(0, 0, 0, t.timescale, mediaTicks, 0x55c40000));
      const hdlr = scpBox("hdlr", scpU32(0, 0), scpText(t.handler), scpU32(0, 0, 0),
        scpText(isVideo ? "VideoHandler\0" : "SoundHandler\0"));
      const mediaHeader = isVideo ? scpBox("vmhd", scpU32(1, 0, 0)) : scpBox("smhd", scpU32(0, 0));
      const dinf = scpBox("dinf", scpBox("dref", scpU32(0, 1), scpBox("url ", scpU32(1))));

      const tables = [t.stsd, scpU32Table("stts", 0, scpRunLength(t.steps), 2)];
      if (t.ctos.some(c => c !== 0)) {
        const signed = t.ctos.some(c => c < 0) ? 0x01000000 : 0;
        tables.push(scpU32Table("ctts", signed, scpRunLength(t.ctos), 2));
      }
      if (isVideo && t.syncs.length < t.sizes.length) tables.push(scpU32Table("stss", 0, t.syncs));
      const perChunk = [];
      t.chunks.forEach((c, i) => {
        if (i === 0 || t.chunks[i - 1].samples !== c.samples) perChunk.push(i + 1, c.samples, 1);
      });
      tables.push(scpU32Table("stsc", 0, perChunk, 3));
      tables.push(scpBox("stsz", scpU32(0, 0, t.sizes.length), scpU32Array(t.sizes)));
      if (large) {
        const offsets = new Uint8Array(t.chunks.length * 8);
        const view = new DataView(offsets.buffer);
        t.chunks.forEach((c, i) => view.setBigUint64(i * 8, BigInt(base + c.at)));
        tables.push(scpBox("co64", scpU32(0, t.chunks.length), offsets));
      } else {
        tables.push(scpU32Table("stco", 0, t.chunks.map(c => base + c.at)));
      }
      return scpBox("trak", tkhd, edts,
        scpBox("mdia", mdhd, hdlr, scpBox("minf", mediaHeader, dinf, scpBox("stbl", ...tables))));
    });
    return scpBox("moov", mvhd, ...traks);
  }
}

if (typeof globalThis !== "undefined") {
  Object.assign(globalThis, { ScpMp4Writer, scpParseMp4Init, scpParseMp4Fragments, scpMp4Span });
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = { ScpMp4Writer, scpParseMp4Init, scpParseMp4Fragments, scpMp4Span };
}
