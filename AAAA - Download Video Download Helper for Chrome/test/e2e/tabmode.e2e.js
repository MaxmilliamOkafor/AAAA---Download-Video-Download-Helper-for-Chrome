// End-to-end test of tab recording, in real Chromium with the real extension.
//
// The page imitates a stream page: a green header, a red "chat" column and a
// player showing a video whose colours are known. Real tab capture, real
// encoder, real downloads; the saved files are then measured with ffprobe.
//
// Needs: playwright (with Chromium) and ffmpeg. Skips if either is missing.
// Run: node test/e2e/tabmode.e2e.js
const assert = require("assert");
const { spawnSync, execFileSync } = require("child_process");
const http = require("http"), fs = require("fs"), os = require("os"), path = require("path");

let chromium;
try { ({ chromium } = require("playwright")); } catch { console.log("  skipped: playwright not installed"); process.exit(0); }
if (spawnSync("ffmpeg", ["-version"]).status !== 0) { console.log("  skipped: ffmpeg not installed"); process.exit(0); }

const EXT = path.resolve(__dirname, "../..");
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "scp-tab-"));
const DOWNLOADS = path.join(WORK, "downloads");
fs.mkdirSync(DOWNLOADS);
// The manifest's "key" fixes the extension's id, so Chromium can be told to
// allow tab capture without the click a real user would make.
const EXT_ID = "mlcghpbkpjmomgpcpeojglkbbhfjmggd";

const VIDEO = path.join(WORK, "player.webm");
execFileSync("ffmpeg", ["-f", "lavfi", "-i", "color=c=blue:size=1280x720:rate=30,drawbox=x='mod(t*200,1200)':y=300:w=80:h=80:color=white:t=fill",
  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "30", "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8",
  "-b:v", "3M", "-c:a", "libopus", VIDEO], { stdio: "ignore" });

const PAGE = `<!doctype html><title>Tab test</title><body style="margin:0;background:#0f0;overflow:hidden">
<video id=v src="/player.webm" loop autoplay style="position:absolute;left:0;top:60px;width:900px;height:506px;background:#000"></video>
<div style="position:absolute;right:0;top:0;width:380px;height:100vh;background:#f00"></div></body>`;
const server = http.createServer((req, res) => {
  if (req.url !== "/player.webm") { res.setHeader("Content-Type", "text/html"); res.end(PAGE); return; }
  const bytes = fs.readFileSync(VIDEO);
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "bytes=0-");
  const start = Number(range[1]), end = range[2] ? Number(range[2]) : bytes.length - 1;
  res.writeHead(206, { "Content-Type": "video/webm", "Accept-Ranges": "bytes", "Content-Range": `bytes ${start}-${end}/${bytes.length}` });
  res.end(bytes.subarray(start, end + 1));
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
const probe = (file, ...args) => execFileSync("ffprobe", ["-v", "error", ...args, "-of", "csv=p=0", file]).toString().trim();
const decodeErrors = file => spawnSync("ffmpeg", ["-v", "error", "-i", file, "-fps_mode", "passthrough", "-enc_time_base", "-1", "-f", "null", "-"]).stderr.toString().trim();
const times = (file, stream) => probe(file, "-select_streams", stream, "-show_entries", "packet=pts_time")
  .split("\n").map(Number).sort((a, b) => a - b);
// Average colour of part of one frame, as [r, g, b].
function colour(file, at, crop) {
  const rgb = execFileSync("ffmpeg", ["-v", "error", "-ss", String(at), "-i", file, "-frames:v", "1",
    "-vf", `crop=${crop},scale=1:1:flags=area`, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
  return [...rgb.subarray(0, 3)];
}

// A clip holds at least what was asked for, plus at most the run-up to the
// keyframe it has to open on (keyframes are 2 seconds apart).
const asked = seconds => [seconds - 0.1, seconds + 2.2];

function checkClip(file, [shortest, longest]) {
  assert.match(file, /\.mp4$/);
  const duration = Number(probe(file, "-show_entries", "format=duration"));
  assert.ok(duration >= shortest && duration <= longest, `lasts ${duration}s, expected ${shortest}-${longest}s`);
  assert.strictEqual(decodeErrors(file), "", "decodes without a single error");
  const video = times(file, "v"), audio = times(file, "a");
  assert.ok(Math.min(video[0], audio[0]) < 0.05, "starts at 0:00");
  const gap = Math.max(...video.slice(1).map((t, i) => t - video[i]));
  assert.ok(gap < 0.6, `no hole in the picture (largest step ${gap.toFixed(2)}s)`);
  assert.ok(Math.abs(video.at(-1) - audio.at(-1)) < 0.6, "sound and picture end together");
  return duration;
}

let passed = 0;
const ok = name => { passed++; console.log(`  ok  ${name}`); };

(async () => {
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const ctx = await chromium.launchPersistentContext(path.join(WORK, "profile"), {
    channel: "chromium", headless: true, downloadsPath: DOWNLOADS, acceptDownloads: true, viewport: { width: 1280, height: 720 },
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--no-sandbox", "--no-proxy-server",
      `--allowlisted-extension-id=${EXT_ID}`, "--autoplay-policy=no-user-gesture-required"]
  });
  try {
    let [sw] = ctx.serviceWorkers();
    if (!sw) sw = await ctx.waitForEvent("serviceworker");
    const errors = [];
    sw.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
    const saved = async count => {
      for (let i = 0; i < 80; i++) {
        const items = await sw.evaluate(() => chrome.downloads.search({ state: "complete", orderBy: ["startTime"] }));
        if (items.length >= count) return items;
        await sleep(250);
      }
      throw new Error(`expected ${count} saved clips`);
    };
    const localCopy = (item, name) => {
      const to = path.join(WORK, name);
      fs.copyFileSync(item.filename, to);
      return to;
    };

    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.bringToFront();
    await page.waitForFunction(() => document.getElementById("v").currentTime > 0.5);

    const started = await sw.evaluate(async () => {
      await scpSaveSettings({ ...SCP_DEFAULT_SETTINGS, captureMode: "tab", autoClipEnabled: false, postRollSeconds: 0, notifyOnClipSaved: false });
      await hydrate();
      const [tab] = await chrome.tabs.query({ url: "http://127.0.0.1/*" });
      globalThis.T = tab.id;
      return startCapture(tab.id);
    });
    assert.strictEqual(started.ok, true, started.error);
    const stored = await sw.evaluate(async () => Object.values((await chrome.storage.session.get("sessions")).sessions));
    assert.deepStrictEqual(stored.map(s => [s.status, s.mode]), [["recording", "tab"]]);
    ok(`recording starts at ${started.quality} and is remembered as running`);

    await sleep(14000);
    const { stats } = await sw.evaluate(() => toOffscreen({ type: "get-stats", tabId: T }));
    assert.strictEqual(stats.cropped, true);
    assert.ok(stats.bufferedSeconds >= 10 && stats.bufferedSeconds <= 17, `${stats.bufferedSeconds}s buffered`);
    ok(`live figures are measured (${stats.width}x${stats.height}, ${stats.frameRate} fps, ${stats.codec})`);

    const card = await ctx.newPage();
    await card.goto(`chrome-extension://${EXT_ID}/dashboard/dashboard.html#live`);
    await card.locator(".solo").first().waitFor({ timeout: 5000 });
    assert.deepStrictEqual(await card.locator(".solo").allTextContents(), ["MP4"], "the stream card names the real format");
    await card.close();
    await page.bringToFront();

    assert.strictEqual((await sw.evaluate(() => requestClip(T, 6))).ok, true);
    const clip = localCopy((await saved(1))[0], "clip.mp4");
    const seconds = checkClip(clip, asked(6));
    ok(`"last 6 seconds" is the last ${seconds.toFixed(1)}s: MP4, from 0:00, no hole, no decode errors`);

    const [w, h] = probe(clip, "-select_streams", "v", "-show_entries", "stream=width,height").split(",").map(Number);
    assert.ok(Math.abs(w / h - 16 / 9) < 0.02, `${w}x${h}`);
    for (const [where, crop] of [["left", `8:${h}:0:0`], ["right", `8:${h}:${w - 8}:0`], ["top", `${w}:8:0:0`], ["bottom", `${w}:8:0:${h - 8}`]]) {
      const [r, g, b] = colour(clip, 1, crop);
      assert.ok(b > 180 && r < 60 && g < 60, `${where} edge shows the player only, got rgb(${r},${g},${b})`);
    }
    ok("only the player is in the picture: no header, no chat column, on any edge");

    // Theater mode halfway: the file must keep one format throughout.
    await page.evaluate(() => { Object.assign(document.getElementById("v").style, { left: "100px", top: "0", width: "640px", height: "360px" }); });
    await sleep(5000);
    assert.strictEqual((await sw.evaluate(() => requestClip(T, 5))).ok, true);
    const moved = localCopy((await saved(2))[1], "moved.mp4");
    checkClip(moved, asked(5));
    assert.strictEqual(probe(moved, "-select_streams", "v", "-show_entries", "stream=width,height"), `${w},${h}`);
    const [r, g, b] = colour(moved, 4.5, `${w}:8:0:${h - 8}`);
    assert.ok(b > 180 && r < 60 && g < 60, `the crop follows the player, got rgb(${r},${g},${b})`);
    ok("when the player moves, the crop follows and the format stays the same");

    // Automation, then the end of the stream: clips must meet exactly.
    const tiles = await sw.evaluate(async () => {
      await scpSaveSettings({ ...(await scpLoadSettings()), autoClipEnabled: true });
      await new Promise(r => setTimeout(r, 7000));
      await toOffscreen({ type: "make-clip", tabId: T, auto: true });
      await new Promise(r => setTimeout(r, 5000));
      await stopCapture(T);
      return true;
    });
    assert.ok(tiles);
    const items = (await saved(4)).slice(2);
    assert.strictEqual(items.length, 2);
    const lengths = items.map((item, i) => checkClip(localCopy(item, `auto${i}.mp4`), [3, 9.5]));
    const total = lengths.reduce((a, x) => a + x, 0);
    assert.ok(total > 11 && total < 14.5, `12s of automation gave ${total.toFixed(1)}s of clips`);
    ok(`automatic clips cover the stream once, tail included (${lengths.map(x => x.toFixed(1)).join("s + ")}s)`);

    for (let i = 0; i < 20 && await sw.evaluate(() => chrome.offscreen.hasDocument()); i++) await sleep(250);
    assert.strictEqual(await sw.evaluate(() => chrome.offscreen.hasDocument()), false);
    ok("the recorder shuts down once everything is saved");

    // A saved clip must play and seek in a browser, not only satisfy ffprobe.
    const played = await page.evaluate(async bytes => {
      const v = document.createElement("video");
      v.src = URL.createObjectURL(new Blob([Uint8Array.from(atob(bytes), c => c.charCodeAt(0))], { type: "video/mp4" }));
      v.muted = true;
      await new Promise((resolve, reject) => { v.onloadeddata = resolve; v.onerror = () => reject(new Error(v.error.message)); });
      const seek = t => new Promise(r => { v.onseeked = r; v.currentTime = t; });
      await seek(3); await seek(1);
      await v.play();
      await new Promise(r => setTimeout(r, 1000));
      return { duration: v.duration, at: v.currentTime };
    }, fs.readFileSync(clip).toString("base64"));
    assert.ok(Math.abs(played.duration - seconds) < 0.1 && played.at > 1.5, JSON.stringify(played));
    ok("the saved file plays and seeks in the browser");

    assert.deepStrictEqual(errors, []);
    ok("no errors in the service worker");
  } finally {
    await ctx.close().catch(() => {});
    server.close();
    if (!process.env.KEEP) fs.rmSync(WORK, { recursive: true, force: true });
    else console.log("kept", WORK);
  }
  console.log(`\n${passed} tab recording end-to-end checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
