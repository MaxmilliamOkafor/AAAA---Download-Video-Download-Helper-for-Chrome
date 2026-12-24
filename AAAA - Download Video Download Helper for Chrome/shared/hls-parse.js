// HLS playlist parsing. Pure functions, no browser APIs, so they can be
// unit-tested directly in Node (see test/hls-parse.test.js).

// Parses a master playlist and returns its video renditions, best first.
// Audio-only renditions are left out. `separateAudio` marks renditions whose
// sound is delivered in a playlist of its own.
function scpParseMasterPlaylist(text, baseUrl) {
  const lines = String(text).split(/\r?\n/).map(l => l.trim());
  const splitGroups = new Set();
  for (const line of lines) {
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    const attrs = scpParseAttributes(line.slice("#EXT-X-MEDIA:".length));
    if (attrs.TYPE === "AUDIO" && attrs.URI) splitGroups.add(attrs["GROUP-ID"]);
  }

  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = scpParseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
    // The URI is the next non-comment, non-empty line.
    const uri = lines.slice(i + 1).find(l => l && !l.startsWith("#"));
    if (!uri) continue;
    const [w, h] = (attrs.RESOLUTION || "").split("x").map(n => parseInt(n, 10) || 0);
    variants.push({
      url: scpResolveUrl(uri, baseUrl),
      bandwidth: parseInt(attrs.BANDWIDTH || attrs["AVERAGE-BANDWIDTH"] || "0", 10) || 0,
      width: w || 0,
      height: h || 0,
      frameRate: parseFloat(attrs["FRAME-RATE"] || "0") || 0,
      codecs: attrs.CODECS || "",
      name: attrs.VIDEO || attrs.NAME || "",
      separateAudio: !!attrs.AUDIO && splitGroups.has(attrs.AUDIO)
    });
  }
  // Resolution is optional, so its absence only means "sound only" when other
  // renditions do state one.
  const video = variants.some(v => v.height) ? variants.filter(v => v.height) : variants;
  // Best first: resolution, then frame rate, then bitrate.
  video.sort((a, b) =>
    (b.height - a.height) ||
    (b.frameRate - a.frameRate) ||
    (b.bandwidth - a.bandwidth)
  );
  return video;
}

// Does this EXT-X-DATERANGE describe advertising? Matches "ad" as a word of
// its own ("twitch-stitched-ad"), never as letters inside another word
// ("broadcast", "metadata").
//
// Twitch also announces ads it shows beside or over the player
// ("twitch-maf-ad", is_stitched: false). The broadcast runs on underneath, so
// cutting those would lose real footage: on Twitch only stitched ads count.
function scpIsAdRange(attrs) {
  if (/^twitch-/i.test(attrs.CLASS || "")) return /stitched-ad/i.test(attrs.CLASS);
  return /(^|[^a-z])(ads?|advert[a-z]*|commercial)([^a-z]|$)/i.test(attrs.CLASS || "") ||
    /^stitched-ad/i.test(attrs.ID || "") ||
    Object.keys(attrs).some(k => k.startsWith("X-TV-TWITCH-AD"));
}

// Parses a media playlist: the actual segment list for one rendition.
//
// Each segment: { seq, url, duration, isAd, discontinuity, mapUrl }.
//
// Ads are recognised three ways, strongest first:
//   1. Dates. An ad range states when it starts and how long it runs, and
//      segments carry their own dates. Where the tag sits in the playlist is
//      meaningless: Twitch keeps it at the top while the window slides.
//   2. Titles. Twitch titles broadcast segments "live" and ad segments
//      otherwise.
//   3. Position, for playlists without dates: CUE-OUT/CUE-IN brackets, or a
//      range's duration counted off from its tag.
function scpParseMediaPlaylist(text, baseUrl) {
  const segments = [];
  const adRanges = [];       // [{ start, end }] epoch ms
  let twitchAds = false;     // the playlist declares Twitch stitched ads
  let mediaSequence = 0;
  let targetDuration = 0;
  let mapUrl = null;         // #EXT-X-MAP in force, used by fMP4 streams
  let endList = false;
  let type = "";
  let encrypted = false;

  let seq = 0;
  let duration = 0;
  let title = "";
  let date = null;           // epoch ms of the next segment, when known
  let discontinuity = false;
  let inCueOut = false;
  let adSecondsRemaining = 0;

  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!line.startsWith("#")) {
      segments.push({
        seq: seq++,
        url: scpResolveUrl(line, baseUrl),
        duration,
        title,
        date,
        discontinuity,
        mapUrl,
        isAd: inCueOut || adSecondsRemaining > 0
      });
      adSecondsRemaining = Math.max(0, adSecondsRemaining - duration);
      if (date != null) date += duration * 1000;
      duration = 0;
      title = "";
      discontinuity = false;
      continue;
    }

    const colon = line.indexOf(":");
    const tag = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1);
    switch (tag) {
      case "#EXTINF": {
        const comma = value.indexOf(",");
        duration = parseFloat(value) || 0;
        title = comma < 0 ? "" : value.slice(comma + 1).trim();
        break;
      }
      case "#EXT-X-MEDIA-SEQUENCE":
        mediaSequence = parseInt(value, 10) || 0;
        if (segments.length === 0) seq = mediaSequence;
        break;
      case "#EXT-X-TARGETDURATION":
        targetDuration = parseFloat(value) || 0;
        break;
      case "#EXT-X-PROGRAM-DATE-TIME": {
        const parsed = Date.parse(value);
        date = Number.isFinite(parsed) ? parsed : null;
        break;
      }
      case "#EXT-X-DISCONTINUITY":
        discontinuity = true;
        break;
      case "#EXT-X-MAP": {
        const attrs = scpParseAttributes(value);
        if (attrs.URI) mapUrl = scpResolveUrl(attrs.URI, baseUrl);
        break;
      }
      case "#EXT-X-KEY":
        encrypted = encrypted || (scpParseAttributes(value).METHOD || "NONE") !== "NONE";
        break;
      case "#EXT-X-PLAYLIST-TYPE":
        type = value.toUpperCase();
        break;
      case "#EXT-X-ENDLIST":
        endList = true;
        break;
      case "#EXT-X-CUE-OUT":
      case "#EXT-X-CUE-OUT-CONT":
      case "#EXT-X-SCTE35-OUT":
        inCueOut = true;
        break;
      case "#EXT-X-CUE-IN":
      case "#EXT-X-SCTE35-IN":
        inCueOut = false;
        adSecondsRemaining = 0; // break ended early
        break;
      case "#EXT-X-DATERANGE": {
        const attrs = scpParseAttributes(value);
        if (!scpIsAdRange(attrs)) break;
        if (/twitch|stitched-ad/i.test(`${attrs.CLASS} ${attrs.ID}`)) twitchAds = true;
        const seconds = parseFloat(attrs.DURATION || attrs["PLANNED-DURATION"] || "0") || 0;
        const start = Date.parse(attrs["START-DATE"] || "");
        if (Number.isFinite(start)) adRanges.push({ start, end: start + seconds * 1000 });
        // Counted off from here only if the segments turn out to be undated.
        adSecondsRemaining = Math.max(adSecondsRemaining, seconds || 0.001);
        break;
      }
      default: // any other tag
    }
  }

  // With dated segments and a dated ad, position is overruled.
  if (adRanges.length && segments.some(s => s.date != null)) {
    adSecondsRemaining = 0;
    const titled = twitchAds && segments.some(s => s.title === "live");
    for (const s of segments) {
      if (s.date == null) continue;
      const middle = s.date + s.duration * 500;
      s.isAd = adRanges.some(r => middle >= r.start && middle < r.end) ||
        (titled && s.title !== "" && s.title !== "live");
    }
  }

  const last = segments[segments.length - 1];
  return {
    segments,
    mediaSequence,
    targetDuration,
    initSegmentUrl: mapUrl,
    endList,
    encrypted,
    // A finished video rather than a live stream.
    recording: endList || type === "VOD",
    adSegmentCount: segments.filter(s => s.isAd).length,
    inAdBreak: inCueOut || adSecondsRemaining > 0 || (!!last && last.isAd && adRanges.length > 0 && last.date != null)
  };
}

function scpIsMasterPlaylist(text) {
  return /^#EXT-X-STREAM-INF:/m.test(String(text));
}

// Parses HLS attribute lists: KEY=VALUE,KEY="quoted,value"
function scpParseAttributes(str) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let m;
  while ((m = re.exec(str)) !== null) {
    let value = m[2];
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    out[m[1].toUpperCase()] = value;
  }
  return out;
}

function scpResolveUrl(uri, baseUrl) {
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return uri;
  }
}

// Picks the best variant, optionally capped to a max height so users can
// bound file size (e.g. clip at 1080p even when the source is 4K). Renditions
// without their own sound are used only when there is nothing else.
function scpPickVariant(variants, maxHeight) {
  if (!variants || variants.length === 0) return null;
  const whole = variants.filter(v => !v.separateAudio);
  const pool = whole.length ? whole : variants;
  if (!maxHeight) return pool[0];
  return pool.find(v => !v.height || v.height <= maxHeight) || pool[pool.length - 1];
}

if (typeof globalThis !== "undefined") {
  Object.assign(globalThis, {
    scpParseMasterPlaylist,
    scpParseMediaPlaylist,
    scpIsMasterPlaylist,
    scpParseAttributes,
    scpResolveUrl,
    scpPickVariant
  });
}
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    scpParseMasterPlaylist,
    scpParseMediaPlaylist,
    scpIsMasterPlaylist,
    scpParseAttributes,
    scpResolveUrl,
    scpPickVariant
  };
}
