// Drives the source buffer against a scripted stream server: outages, hangs,
// expired addresses, encoder restarts, ads, full buffers.
// Run: node test/hls-buffer.test.js
const assert = require("assert");
Object.assign(globalThis, require("../shared/hls-parse.js"));
globalThis.scpBufferSeconds = s => (s.bufferMinutes || 0) * 60;
globalThis.scpCodecLabel = () => "H.264";
const { ScpHlsBuffer } = require("../offscreen/hls-buffer.js");

const timing = { playlistTimeoutMs: 60, segmentTimeoutMs: 60, retryMs: [5, 5, 10], giveUpMs: 400, minPollMs: 5 };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (check, what, ms = 2000) => {
  for (const t = Date.now(); Date.now() - t < ms; await sleep(5)) if (check()) return;
  throw new Error("timed out waiting for: " + what);
};

// A live stream whose window the test advances by hand.
function server() {
  const s = { next: 100, first: 95, tags: {}, fail: null, end: false, base: "https://cdn/a", log: [], targetDuration: 0.01 };
  s.playlist = () => {
    const lines = ["#EXTM3U", `#EXT-X-TARGETDURATION:${s.targetDuration}`, `#EXT-X-MEDIA-SEQUENCE:${s.first}`];
    for (let i = s.first; i < s.next; i++) lines.push(...(s.tags[i] || []), "#EXTINF:2,", `${i}.ts`);
    if (s.end) lines.push("#EXT-X-ENDLIST");
    return lines.join("\n");
  };
  s.publish = (n = 1) => { s.next += n; s.first = Math.max(s.first, s.next - 5); };
  globalThis.fetch = async (url, { signal } = {}) => {
    s.log.push(url);
    const verdict = s.fail && s.fail(url);
    if (verdict === "hang") return new Promise((_, no) => signal.addEventListener("abort", () => no(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    if (verdict === "drop") throw new TypeError("Failed to fetch");
    if (verdict) return new Response("", { status: verdict });
    if (url.endsWith("master.m3u8")) {
      return new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,FRAME-RATE=60\n${s.base}/hi.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,FRAME-RATE=60\n${s.base}/lo.m3u8`);
    }
    if (url.endsWith(".m3u8")) return new Response(s.playlist());
    return new Response(url.split("/").pop().padEnd(1000, "."));
  };
  return s;
}
const make = (over = {}) => {
  const ended = [];
  const b = new ScpHlsBuffer({ tabId: 1, playlistUrl: "https://cdn/master.m3u8", settings: { bufferMinutes: 30, outputFormat: "original", ...over.settings },
    onEnd: m => ended.push(m), timing: { ...timing, ...over.timing }, ...over.hooks });
  b.ended = ended;
  return b;
};
const seqs = b => b.segments.map(s => s.seq);

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

(async () => {
  await test("starts at the live edge on the best rendition and follows in order", async () => {
    const s = server(), b = make();
    const { variant } = await b.start();
    assert.strictEqual(variant.height, 1080);
    assert.deepStrictEqual(seqs(b), [99], "one segment, not the whole backlog");
    for (let i = 0; i < 6; i++) { s.publish(); await sleep(12); }
    await until(() => b.segments.length === 7, "7 segments");
    assert.deepStrictEqual(seqs(b), [99, 100, 101, 102, 103, 104, 105]);
    assert.ok(b.segments.slice(1).every(x => !x.discontinuity));
    b.stop();
  });

  await test("a segment that fails once is retried in its place, never out of order", async () => {
    const s = server(), b = make();
    await b.start();
    let failures = 2;
    s.fail = url => url.endsWith("/100.ts") && failures-- > 0 ? 500 : null;
    s.publish(3);
    await until(() => b.segments.length === 4, "recovery");
    assert.deepStrictEqual(seqs(b), [99, 100, 101, 102]);
    b.stop();
  });

  await test("a segment that never arrives is left out and marked as a gap", async () => {
    const s = server(), b = make();
    await b.start();
    s.fail = url => url.endsWith("/100.ts") ? 404 : null;
    s.publish(3);
    await until(() => b.segments.length === 3, "skip");
    assert.deepStrictEqual(b.segments.map(x => [x.seq, x.discontinuity]), [[99, false], [101, true], [102, false]]);
    b.stop();
  });

  await test("survives an outage far longer than the old six-second limit", async () => {
    const s = server(), b = make();
    await b.start();
    s.fail = () => "drop";
    await sleep(200);
    assert.strictEqual(b.stats().reconnecting, true);
    s.publish(3); s.fail = null;
    await until(() => b.segments.length >= 3, "recovery");
    assert.deepStrictEqual(b.ended, []);
    assert.strictEqual(b.stats().reconnecting, false);
    assert.strictEqual(b.segments[1].discontinuity, true);
    b.stop();
  });

  await test("a request that hangs is abandoned instead of freezing the capture", async () => {
    const s = server(), b = make();
    await b.start();
    let hang = true;
    s.fail = url => hang && url.endsWith("hi.m3u8") ? (hang = false, "hang") : null;
    s.publish();
    await until(() => b.segments.length === 2, "recovery from the hang");
    b.stop();
  });

  await test("an expired address is replaced through the page's current one, same quality", async () => {
    const s = server();
    const b = make({ hooks: { refreshUrls: async () => ["https://cdn/new-master.m3u8"] } });
    await b.start();
    s.fail = url => url === "https://cdn/master.m3u8" || url.includes("/a/") ? 403 : null;
    s.base = "https://cdn/b";
    s.publish(2);
    await until(() => b.segments.some(x => x.seq >= 100), "footage from the new address");
    assert.strictEqual(b.mediaUrl, "https://cdn/b/hi.m3u8");
    assert.strictEqual(b.stats().reconnects, 1);
    b.stop();
  });

  await test("gives up in the end, once, and lets the owner save first", async () => {
    const s = server();
    let kept = -1;
    const b = make({ hooks: { onEnd: async () => { await sleep(20); kept = b.segments.length; } } });
    await b.start();
    s.fail = () => 404;
    await until(() => b.stopped, "giving up", 3000);
    assert.strictEqual(kept, 1, "footage is still there when onEnd runs");
  });

  await test("a playlist that stops moving counts as the end", async () => {
    server(); const b = make();
    await b.start();
    await until(() => b.ended.length, "stall detection", 3000);
    assert.match(b.ended[0], /stopped sending/);
  });

  await test("an encoder restart (numbering starts over) is followed", async () => {
    const s = server(), b = make();
    await b.start();
    s.first = 0; s.next = 2;
    await until(() => b.segments.length >= 2, "new numbering");
    s.publish();
    await until(() => b.segments.length >= 3, "following it");
    assert.deepStrictEqual(b.segments.map(x => [x.seq, x.discontinuity]), [[99, false], [1, true], [2, false]]);
    b.stop();
  });

  await test("an out-of-date playlist from a CDN edge is ignored, not re-downloaded", async () => {
    const s = server(), b = make();
    await b.start();
    s.publish(3); await until(() => b.segments.length === 4, "catching up");
    s.next -= 2; await sleep(30); s.next += 3;
    await until(() => b.segments.length === 5, "moving on");
    assert.deepStrictEqual(b.segments.map(x => [x.seq, x.discontinuity]), [99, 100, 101, 102, 103].map(q => [q, false]));
    b.stop();
  });

  await test("ads are never downloaded, and the cut is marked", async () => {
    const s = server(), b = make();
    await b.start();
    s.tags[100] = ["#EXT-X-CUE-OUT:4"]; s.tags[102] = ["#EXT-X-CUE-IN"];
    s.publish(4);
    await until(() => b.segments.length === 3, "content after the ad");
    assert.deepStrictEqual(b.segments.map(x => [x.seq, x.discontinuity]), [[99, false], [102, true], [103, false]]);
    assert.ok(!s.log.some(u => /\/10[01]\.ts/.test(u)));
    assert.strictEqual(b.stats().adSecondsExcluded, 4);
    b.stop();
  });

  await test("switching quality mid-download leaves one loop and no mixed footage", async () => {
    const s = server(), b = make();
    await b.start();
    s.publish(2);
    await b.switchTo("https://cdn/a/lo.m3u8");
    for (let i = 0; i < 5; i++) { s.publish(); await sleep(12); }
    await until(() => b.segments.length >= 6, "low rendition footage");
    assert.deepStrictEqual(seqs(b), [...new Set(seqs(b))].sort((x, y) => x - y), "no duplicates, in order");
    const before = s.log.filter(u => u.includes("hi.m3u8")).length;
    await sleep(50);
    assert.strictEqual(s.log.filter(u => u.includes("hi.m3u8")).length, before, "the old rendition is no longer polled");
    b.stop();
  });

  await test("a full buffer asks for unsaved footage to be saved before dropping any", async () => {
    const s = server(); let cursor = 0, asked = 0;
    const b = make({ settings: { bufferMinutes: 10 / 60 }, hooks: { isProtected: x => x.n >= cursor, onPressure: () => { asked++; } } });
    await b.start();
    s.publish(5); await sleep(40);
    assert.strictEqual(b.segments.length, 6, "12s held against a 10s limit: nothing saved yet, nothing dropped");
    assert.ok(asked > 0);
    cursor = Infinity; s.publish(); await until(() => b.seconds <= 10, "trimming once saved");
    cursor = 0; for (let i = 0; i < 12; i++) { s.publish(); await sleep(12); }
    assert.ok(b.seconds <= 20, "never beyond twice the limit");
    b.stop();
  });

  await test("recordings and encrypted streams are refused up front", async () => {
    const s = server(); s.end = true;
    await assert.rejects(make().start(), /recording/);
    const e = server(); e.tags[95] = ['#EXT-X-KEY:METHOD=AES-128,URI="k"'];
    await assert.rejects(make().start(), /encrypted/);
  });

  console.log(`\n${passed} source buffer tests passed`);
})().catch(e => { console.error(e); process.exit(1); });
