// No limit on length or size: a two-hour stream of more than 4 GB is recorded
// and exported whole, as one file, with a single click on "All". 4 GB is where
// 32-bit file offsets end; two hours and 4 GB are also beyond every limit the
// extension used to have. The server offers the stream faster than real time.
//
// Needs: playwright (with Chromium), ffmpeg and about 15 GB of free disk.
// Run: node test/e2e/long.e2e.js
const assert = require("assert");
const { spawnSync, execFileSync } = require("child_process");
const http = require("http"), fs = require("fs"), os = require("os"), path = require("path");

let chromium;
try { ({ chromium } = require("playwright")); } catch { console.log("  skipped: playwright not installed"); process.exit(0); }
if (spawnSync("ffmpeg", ["-version"]).status !== 0) { console.log("  skipped: ffmpeg not installed"); process.exit(0); }

const EXT = path.resolve(__dirname, "../..");
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "scp-long-"));
const DOWNLOADS = path.join(WORK, "downloads");
fs.mkdirSync(DOWNLOADS);
const LOOP = 20, AHEAD = 150, TOTAL = 3840; // 2-second segments; the footage repeats every 40 seconds
const EXPECTED = (TOTAL - AHEAD) * 2; // recording begins at the live edge
execFileSync("ffmpeg", ["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30,noise=alls=40:allf=t", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
  "-t", String(LOOP * 2), "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "5M", "-minrate", "5M", "-maxrate", "5M", "-bufsize", "5M", "-g", "60", "-sc_threshold", "0", "-c:a", "aac",
  "-f", "hls", "-hls_time", "2", "-hls_list_size", "0", "-hls_segment_filename", path.join(WORK, "seg%02d.ts"), path.join(WORK, "ref.m3u8")], { stdio: "ignore" });
const segments = Array.from({ length: LOOP }, (_, i) => fs.readFileSync(path.join(WORK, `seg${String(i).padStart(2, "0")}.ts`)));

let served = 0;
const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (url.endsWith("live.m3u8")) {
    // Always AHEAD segments ahead of what was fetched, as if time ran fast.
    const newest = Math.min(TOTAL - 1, served + AHEAD), first = Math.max(0, newest - 300);
    const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:2", `#EXT-X-MEDIA-SEQUENCE:${first}`];
    for (let i = first; i <= newest; i++) {
      if (i % LOOP === 0) lines.push("#EXT-X-DISCONTINUITY");
      lines.push("#EXTINF:2.000,live", `s${i}.ts`);
    }
    res.end(lines.join("\n"));
    return;
  }
  const m = /\/s(\d+)\.ts$/.exec(url);
  if (m) { served = Math.max(served, Number(m[1])); res.end(segments[Number(m[1]) % LOOP]); return; }
  res.setHeader("Content-Type", "text/html");
  res.end('<title>Marathon - Twitch</title><script>fetch("/live.m3u8")</script>');
});

let passed = 0;
const ok = name => { passed++; console.log(`  ok  ${name}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const ctx = await chromium.launchPersistentContext(path.join(WORK, "profile"), {
    channel: "chromium", headless: true, downloadsPath: DOWNLOADS, acceptDownloads: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--no-sandbox", "--no-proxy-server",
      `--host-resolver-rules=MAP www.twitch.tv 127.0.0.1:${server.address().port}`]
  });
  try {
    let [sw] = ctx.serviceWorkers();
    if (!sw) sw = await ctx.waitForEvent("serviceworker");
    // Someone upgrading from the version that stopped at 30 minutes or 4 GB.
    await sw.evaluate(() => chrome.storage.sync.set({ settings: { bufferMinutes: 30, maxBufferMB: 4000, autoClipEnabled: false } }));
    const page = await ctx.newPage();
    await page.goto("http://www.twitch.tv/marathon");
    const dash = await ctx.newPage();
    await dash.goto(`chrome-extension://${new URL(sw.url()).host}/dashboard/dashboard.html#live`);
    const stats = () => dash.evaluate(async () => (await chrome.runtime.sendMessage({ target: "background", type: "get-sessions" })).sessions[0]?.stats);

    let s = null;
    for (let i = 0, last = -1, still = 0; i < 600 && still < 6; i++) {
      await sleep(1000);
      s = await stats();
      const now = s ? s.bufferedSeconds : 0;
      still = now === last && now > 100 ? still + 1 : 0;
      last = now;
    }
    assert.strictEqual(s.maxBufferSeconds, 0, "the old limits are lifted for existing users too");
    assert.strictEqual(s.bufferedSeconds, EXPECTED, "every second since recording began");
    assert.ok(s.bufferedBytes > 2 ** 32, `${(s.bufferedBytes / 1024 ** 3).toFixed(2)} GB kept`);
    ok(`the whole stream is kept: ${(s.bufferedSeconds / 3600).toFixed(2)} hours, ${(s.bufferedBytes / 1024 ** 3).toFixed(2)} GB`);

    const t0 = Date.now();
    await dash.getByText("All", { exact: true }).first().click();
    let clip = null;
    for (let i = 0; i < 400 && !(clip && clip.local === "saved"); i++) {
      await sleep(1000);
      [clip] = await dash.evaluate(async () => (await chrome.storage.local.get("clipHistory")).clipHistory || []);
      assert.ok(!clip || clip.local !== "failed", clip && clip.localError);
    }
    assert.ok(clip && clip.local === "saved", "saved in time");
    ok(`one click on "All" exports it as one file in ${Math.round((Date.now() - t0) / 1000)}s`);

    const files = fs.readdirSync(DOWNLOADS).map(f => path.join(DOWNLOADS, f));
    assert.strictEqual(files.length, 1);
    const size = fs.statSync(files[0]).size;
    assert.ok(size > 2 ** 32, `${size} bytes`);
    const duration = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", files[0]]));
    assert.ok(Math.abs(duration - s.bufferedSeconds) < 10, `${duration}s`);
    for (const at of [0, duration / 2, duration - 20]) {
      const run = spawnSync("ffmpeg", ["-v", "error", "-ss", String(at), "-i", files[0], "-t", "15", "-f", "null", "-"]);
      assert.strictEqual(run.stderr.toString().trim(), "", `decodes cleanly at ${at}s`);
    }
    ok(`the file is complete: ${(duration / 3600).toFixed(2)} hours, ${(size / 1e9).toFixed(1)} GB, clean at the start, middle and end`);

    await page.close();
    await sleep(3000);
    assert.strictEqual(await sw.evaluate(() => chrome.offscreen.hasDocument()), false);
    const left = await dash.evaluate(async () => {
      let bytes = 0;
      const walk = async dir => { for await (const h of dir.values()) h.kind === "file" ? bytes += (await h.getFile()).size : await walk(h); };
      await walk(await navigator.storage.getDirectory());
      return bytes;
    });
    assert.strictEqual(left, 0, `${left} bytes left behind`);
    ok("when the stream ends, its working files are removed from the disk");
  } finally {
    await ctx.close().catch(() => {});
    server.close();
    fs.rmSync(WORK, { recursive: true, force: true });
  }
  console.log(`\n${passed} long stream checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
