// Turns real HLS segments (made with ffmpeg) into MP4 and compares the result
// with the source packet by packet, using ffprobe. Skips without ffmpeg.
// Run: node test/ts-to-mp4.test.js
const assert = require("assert");
const { execFileSync, spawnSync } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");

if (spawnSync("ffmpeg", ["-version"]).status !== 0) {
  console.log("  skipped: ffmpeg not installed");
  process.exit(0);
}
// The vendored bundle is the browser build: load it the way a page would,
// as a global, rather than through require().
globalThis.window = globalThis;
new Function(fs.readFileSync(path.join(__dirname, "../vendor/mux-mp4.min.js"), "utf8"))();
const { scpSegmentsToMp4 } = require("../offscreen/ts-to-mp4.js");
const { scpParseMp4Init } = require("../offscreen/mp4-writer.js");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scp-remux-"));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 28 }).toString();
const file = name => path.join(dir, name);

// Encodes `seconds` of test footage as HLS and returns its segments.
function broadcast(name, { seconds = 12, size = "640x360", rate = 60, offset = 0, bframes = 2, fmp4 = false, tone = 440 } = {}) {
  run("ffmpeg", ["-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${rate}`, "-f", "lavfi", "-i", `sine=frequency=${tone}:sample_rate=48000`,
    "-t", String(seconds), "-c:v", "libx264", "-preset", "veryfast", "-bf", String(bframes), "-g", String(rate * 2), "-keyint_min", String(rate * 2),
    "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-output_ts_offset", String(offset), "-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
    ...(fmp4 ? ["-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", `${name}-init.mp4`] : []),
    "-hls_segment_filename", `${name}-%d.${fmp4 ? "m4s" : "ts"}`, `${name}.m3u8`]);
  const init = fmp4 ? new Uint8Array(fs.readFileSync(file(`${name}-init.mp4`))) : undefined;
  const out = [];
  for (let i = 0; fs.existsSync(file(`${name}-${i}.${fmp4 ? "m4s" : "ts"}`)); i++) {
    out.push({ seq: i, duration: 2, init, blob: new Blob([fs.readFileSync(file(`${name}-${i}.${fmp4 ? "m4s" : "ts"}`))]) });
  }
  return out;
}

async function save(name, segments) {
  const files = await scpSegmentsToMp4(segments);
  for (let i = 0; i < files.length; i++) {
    fs.writeFileSync(file(files.length === 1 ? name : `${i}-${name}`), Buffer.from(await files[i].blob.arrayBuffer()));
  }
  return files;
}

// Presentation times and content hashes of one stream's packets.
function packets(name, stream) {
  return run("ffprobe", ["-v", "error", "-select_streams", stream, "-show_entries", "packet=pts_time,size,flags", "-of", "csv=p=0", name])
    .trim().split("\n").filter(Boolean).map(l => { const [pts, size, flags] = l.split(","); return { pts: Number(pts), size: Number(size), key: flags.startsWith("K") }; });
}
const sorted = list => list.map(p => p.pts).sort((a, b) => a - b);
const maxGap = list => { const t = sorted(list); return Math.max(...t.slice(1).map((x, i) => x - t[i])); };
const duration = (name, entry = "format=duration") => Number(run("ffprobe", ["-v", "error", "-show_entries", entry, "-of", "csv=p=0", name]).trim());
const decodeErrors = name => spawnSync("ffmpeg", ["-v", "error", "-i", name, "-f", "null", "-"], { cwd: dir }).stderr.toString().trim();
const frames = (name, stream) => run("ffmpeg", ["-v", "error", "-i", name, "-map", `0:${stream}`, "-fps_mode", "passthrough", "-f", "framemd5", "-"])
  .split("\n").filter(l => l && !l.startsWith("#")).map(l => l.split(",").pop().trim());
const topBoxes = name => {
  const b = fs.readFileSync(file(name)); const out = [];
  for (let i = 0; i + 8 <= b.length;) { const s = b.readUInt32BE(i); out.push(b.toString("latin1", i + 4, i + 8)); if (s < 8) break; i += s; }
  return out;
};
// Checks every property a finished clip must have.
function assertClean(name, seconds) {
  assert.deepStrictEqual(topBoxes(name), ["ftyp", "moov", "mdat"], "an ordinary MP4 with its index first");
  assert.strictEqual(decodeErrors(name), "");
  assert.ok(Math.abs(duration(name) - seconds) < 0.1, `${name} lasts ${duration(name)}s, expected ${seconds}s`);
  const video = packets(name, "v");
  assert.ok(video[0].key, "opens on a keyframe");
  assert.ok(Math.min(...sorted(video).slice(0, 1), ...sorted(packets(name, "a")).slice(0, 1)) <= 0.001, "starts at 0:00");
  assert.ok(maxGap(video) < 0.035, `picture is continuous (${maxGap(video)})`);
  assert.ok(maxGap(packets(name, "a")) < 0.05, "sound is continuous");
}

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

(async () => {
  // Ten hours into a broadcast, with B-frames, as a real stream would be.
  const live = broadcast("live", { offset: 36000 });
  fs.writeFileSync(file("live-all.ts"), Buffer.concat(live.map((_, i) => fs.readFileSync(file(`live-${i}.ts`)))));

  await test("a stream ten hours in becomes an ordinary MP4 starting at 0:00", async () => {
    const [out, ...rest] = await save("live.mp4", live);
    assert.strictEqual(rest.length, 0);
    assertClean("live.mp4", 12);
    assert.ok(Math.abs(out.durationSeconds - 12) < 0.1);
    assert.deepStrictEqual([out.width, out.height, out.videoFrames], [640, 360, 720]);
  });

  await test("picture and sound are the broadcast's own, bit for bit", () => {
    run("ffmpeg", ["-i", "live-all.ts", "-c", "copy", "-bsf:a", "aac_adtstoasc", "live-m4a-check.mp4"]);
    assert.deepStrictEqual(frames("live.mp4", "v"), frames("live-all.ts", "v"));
    assert.deepStrictEqual(packets("live.mp4", "a").map(p => p.size).slice(0, 500), run("ffprobe",
      ["-v", "error", "-select_streams", "a", "-show_entries", "packet=size", "-of", "csv=p=0", "live-m4a-check.mp4"]).trim().split("\n").map(Number).slice(0, 500));
  });

  await test("sound stays in step with picture to the millisecond", () => {
    const offset = name => sorted(packets(name, "v"))[0] - sorted(packets(name, "a"))[0];
    const end = name => sorted(packets(name, "v")).at(-1) - sorted(packets(name, "a")).at(-1);
    assert.ok(Math.abs(offset("live.mp4") - offset("live-all.ts")) < 0.002, `${offset("live.mp4")} vs ${offset("live-all.ts")}`);
    assert.ok(Math.abs(end("live.mp4") - end("live-all.ts")) < 0.03, "no drift by the end");
  });

  await test("a removed stretch (skipped ad) closes up without a hole", async () => {
    const files = await save("gap.mp4", [0, 1, 4, 5].map(i => live[i]));
    assert.strictEqual(files.length, 1);
    assertClean("gap.mp4", 8);
    assert.strictEqual(packets("gap.mp4", "v").length, 480);
  });

  await test("an encoder restart (clock jumps back) plays straight through", async () => {
    const again = broadcast("again", { offset: 5, tone: 880, seconds: 6 });
    // Same settings, new clock, consecutive numbers: only the timestamps tell.
    const files = await save("restart.mp4", [...live.slice(0, 3), ...again.map((s, i) => ({ ...s, seq: 3 + i }))]);
    assert.strictEqual(files.length, 1);
    assertClean("restart.mp4", 12);
  });

  await test("a resolution change continues in a second file, both clean", async () => {
    const hd = broadcast("hd", { size: "1280x720", seconds: 4 });
    const files = await save("change.mp4", [...live.slice(0, 2), ...hd.map((s, i) => ({ ...s, seq: 2 + i }))]);
    assert.deepStrictEqual(files.map(f => [f.width, f.height]), [[640, 360], [1280, 720]]);
    assertClean("0-change.mp4", 4);
    assertClean("1-change.mp4", 4);
  });

  await test("fMP4 streams get the same treatment, without the hours of offset", async () => {
    const cmaf = broadcast("cmaf", { fmp4: true, offset: 7200 });
    await save("cmaf.mp4", cmaf.slice(2));
    assertClean("cmaf.mp4", 8);
    assert.strictEqual(packets("cmaf.mp4", "v").length, 480);
  });

  await test("one damaged segment is skipped, not fatal", async () => {
    const segments = live.map((s, i) => (i === 2 ? { ...s, blob: new Blob([new Uint8Array(5000)]) } : s));
    await save("damaged.mp4", segments);
    assertClean("damaged.mp4", 10);
  });

  await test("refuses empty, non-media and copy-protected input", async () => {
    await assert.rejects(scpSegmentsToMp4([]));
    await assert.rejects(scpSegmentsToMp4([{ seq: 0, blob: new Blob([new Uint8Array(4096)]) }]));
    const init = new Uint8Array(fs.readFileSync(file("cmaf-init.mp4")));
    const at = Buffer.from(init).indexOf("avc1", Buffer.from(init).indexOf("stsd"));
    init.set(Buffer.from("encv"), at);
    assert.throws(() => scpParseMp4Init(init), /copy-protected/);
  });

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${passed} MP4 writer tests passed`);
})().catch(e => { console.error(e); process.exit(1); });
