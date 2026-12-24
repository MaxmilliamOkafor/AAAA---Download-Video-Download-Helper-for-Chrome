// Turns captured HLS segments into finished MP4 files, without re-encoding.
//
// Twitch and Kick deliver MPEG-TS, which editors read but most upload tools
// reject. mux.js (Apache-2.0, vendored in /vendor) rewraps each segment's
// H.264/AAC samples as an MP4 fragment; segments that are already fMP4 skip
// that step. mp4-writer.js then assembles one ordinary, indexed MP4.
//
// Segments go through one at a time, so a long clip never exists as a single
// array in memory.

// Rewraps one MPEG-TS segment. Timestamps stay those of the broadcast, which
// lets the writer see gaps and jumps. Returns { init, fragments } bytes.
function scpTransmuxTs(bytes, muxLib) {
  const mux = muxLib || (typeof muxjs !== "undefined" ? muxjs : null);
  // The MP4-only bundle exposes Transmuxer at the top level; the full bundle
  // nests it under .mp4. Accept either.
  const Transmuxer = mux && ((mux.mp4 && mux.mp4.Transmuxer) || mux.Transmuxer);
  if (!Transmuxer) throw new Error("MP4 remuxer unavailable");
  const pieces = [];
  let init = null;
  let failure = null;
  const transmuxer = new Transmuxer({ keepOriginalTimestamps: true });
  transmuxer.on("data", event => {
    if (event.initSegment && event.initSegment.byteLength) init = event.initSegment;
    if (event.data && event.data.byteLength) pieces.push(event.data);
  });
  transmuxer.on("error", err => { failure = failure || new Error((err && err.message) || "remux error"); });
  transmuxer.push(bytes);
  transmuxer.flush();
  transmuxer.dispose();
  if (failure) throw failure;
  if (!init || pieces.length === 0) throw new Error("no H.264 or AAC media in this segment");
  if (pieces.length === 1) return { init, fragments: pieces[0] };
  const fragments = new Uint8Array(pieces.reduce((a, p) => a + p.byteLength, 0));
  let at = 0;
  for (const p of pieces) { fragments.set(p, at); at += p.byteLength; }
  return { init, fragments };
}

// segments, in playback order:
//   { blob, seq, discontinuity, init }   init: Uint8Array for fMP4, absent for TS
// Returns [{ blob, durationSeconds, width, height, videoFrames }], normally
// one file; more only when the broadcast changed resolution or encoder setup.
// A single damaged segment is skipped; throws when nothing could be used.
async function scpSegmentsToMp4(segments, { muxLib = null, openExport = null, onProgress = null } = {}) {
  if (!segments || segments.length === 0) throw new Error("nothing to remux");
  const writer = new ScpMp4Writer({ openExport });
  const inits = new Map(); // fMP4 init bytes -> parsed
  let previousSeq = null;
  let skipped = false;
  let lastError = null;
  let used = 0;

  try {
    return await assemble();
  } catch (e) {
    await writer.discard();
    throw e;
  }

  async function assemble() {
    for (const [index, segment] of segments.entries()) {
      if (onProgress) onProgress(index / segments.length);
      const gap = skipped || !!segment.discontinuity ||
        (previousSeq != null && segment.seq != null && segment.seq !== previousSeq + 1);
      previousSeq = segment.seq == null ? null : segment.seq;
      const source = new Uint8Array(await segment.blob.arrayBuffer());
      try {
        let added;
        if (segment.init) {
          if (!inits.has(segment.init)) inits.set(segment.init, scpParseMp4Init(segment.init));
          const init = inits.get(segment.init);
          if (!init) throw new Error("unreadable init segment");
          added = writer.add(source, { init, blob: segment.blob, discontinuity: gap });
        } else {
          const { init, fragments } = scpTransmuxTs(source, muxLib);
          added = writer.add(fragments, { init: scpParseMp4Init(init), discontinuity: gap });
        }
        skipped = !added;
        if (added) used++;
      } catch (e) {
        if (/copy-protected/.test(e.message)) throw e;
        lastError = e;
        skipped = true;
      }
      await writer.drain(); // a full disk is a real failure, not a damaged segment
    }
    // Losing most of the footage is not a success: the caller keeps the
    // original segments instead.
    if (used < segments.length / 2) throw lastError || new Error("remux produced no media");
    const files = await writer.finish();
    if (files.length === 0) throw new Error("remux produced no media");
    return files;
  }
}

if (typeof module !== "undefined" && module.exports) {
  Object.assign(globalThis, require("./mp4-writer.js"));
  module.exports = { scpSegmentsToMp4, scpTransmuxTs };
}
if (typeof globalThis !== "undefined") Object.assign(globalThis, { scpSegmentsToMp4, scpTransmuxTs });
