// End-to-end test of what goes wrong when nobody is watching: Chrome shutting
// the service worker down mid-recording, the stream server failing, pages
// changing channel without reloading, previews of other channels, old
// broadcasts, and stopping by hand.
//
// Needs: playwright (with Chromium) and ffmpeg. Skips if either is missing.
// Run: node test/e2e/resilience.e2e.js
const assert = require("assert");
const { spawnSync, execFileSync } = require("child_process");
const http = require("http"), fs = require("fs"), os = require("os"), path = require("path");

let chromium;
try { ({ chromium } = require("playwright")); } catch { console.log("  skipped: playwright not installed"); process.exit(0); }
if (spawnSync("ffmpeg", ["-version"]).status !== 0) { console.log("  skipped: ffmpeg not installed"); process.exit(0); }

const EXT = path.resolve(__dirname, "../..");
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "scp-res-"));
const STREAM = path.join(WORK, "stream"), DOWNLOADS = path.join(WORK, "downloads");
fs.mkdirSync(STREAM); fs.mkdirSync(DOWNLOADS);
const SEGMENTS = 90; // one second each
execFileSync("ffmpeg", ["-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
  "-t", String(SEGMENTS), "-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-sc_threshold", "0", "-c:a", "aac",
  "-f", "hls", "-hls_time", "1", "-hls_list_size", "0", "-hls_segment_filename", path.join(STREAM, "seg%02d.ts"), path.join(STREAM, "ref.m3u8")], { stdio: "ignore" });

// Every channel page plays its own stream; `go(name)` changes channel the way
// Twitch does: next stream's playlist first, address afterwards, no reload.
const PAGE = `<title>chan - Twitch</title><script>
  let timer;
  function play(name) { fetch("/channel/hls/" + name + ".m3u8?token=1"); clearInterval(timer); timer = setInterval(() => fetch("/v/" + name + "/hi.m3u8"), 700); }
  function go(name) { play(name); setTimeout(() => history.pushState({}, "", "/" + name), 400); }
  function preview(name) { fetch("/channel/hls/" + name + ".m3u8?preview=1"); }
  play(location.pathname.slice(1));
</script>`;

const born = Date.now();
const outage = new Set();
const requests = [];
const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  requests.push(url);
  let m = /^\/channel\/hls\/(\w+)\.m3u8$/.exec(url);
  if (m) {
    if (outage.has(m[1])) { res.statusCode = 503; res.end(); return; }
    res.end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,FRAME-RATE=30,CODECS="avc1.4d401e,mp4a.40.2"\n/v/${m[1]}/hi.m3u8`);
    return;
  }
  m = /^\/v\/(\w+)\/(.+)$/.exec(url);
  if (m && outage.has(m[1])) { res.statusCode = 503; res.end(); return; }
  if (m && m[2] === "hi.m3u8") {
    const vod = m[1] === "oldshow";
    const newest = vod ? 9 : Math.min(SEGMENTS - 1, 3 + Math.floor((Date.now() - born) / 1000));
    const first = vod ? 0 : Math.max(0, newest - 9);
    const lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:1", `#EXT-X-MEDIA-SEQUENCE:${first}`, ...(vod ? ["#EXT-X-PLAYLIST-TYPE:VOD"] : [])];
    for (let i = first; i <= newest; i++) lines.push("#EXTINF:1.000,", `seg${String(i).padStart(2, "0")}.ts`);
    if (vod) lines.push("#EXT-X-ENDLIST");
    res.end(lines.join("\n"));
    return;
  }
  if (m) { res.end(fs.readFileSync(path.join(STREAM, path.basename(m[2])))); return; }
  res.setHeader("Content-Type", "text/html");
  res.end(PAGE);
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
let passed = 0;
const ok = name => { passed++; console.log(`  ok  ${name}`); };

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
    await sleep(500);
    const id = new URL(sw.url()).host;
    // An extension page stands in for the popup: it outlives the worker, and
    // sending it a message wakes a suspended worker as in real use.
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${id}/dashboard/dashboard.html`);
    const status = () => popup.evaluate(async () => ({
      ...(await chrome.runtime.sendMessage({ target: "background", type: "get-sessions" })),
      history: (await chrome.storage.local.get("clipHistory")).clipHistory || []
    }));
    const names = async () => (await status()).sessions.map(s => s.streamer).sort();
    const until = async (check, what, ms = 12000) => {
      for (const t = Date.now(); Date.now() - t < ms; await sleep(250)) if (await check()) return;
      throw new Error(`timed out waiting for: ${what}; status ${JSON.stringify(await status()).slice(0, 600)}`);
    };
    const open = async name => { const p = await ctx.newPage(); await p.goto(`http://www.twitch.tv/${name}`); return p; };
    const buffered = async name => { const s = (await status()).sessions.find(x => x.streamer === name); return s && s.stats ? s.stats.bufferedSeconds : -1; };

    const alpha = await open("alpha"), bravo = await open("bravo"), charlie = await open("charlie");
    await until(async () => (await names()).join() === "alpha,bravo,charlie", "three recordings");
    ok("three channels record at the same time, each started by itself");

    const vod = await open("oldshow");
    await sleep(2500);
    assert.deepStrictEqual(await names(), ["alpha", "bravo", "charlie"]);
    await vod.close();
    ok("a finished broadcast is not mistaken for a live stream");

    await alpha.evaluate(() => preview("zulu"));
    await sleep(1500);
    assert.deepStrictEqual(await names(), ["alpha", "bravo", "charlie"]);
    assert.ok(!requests.some(u => u.startsWith("/v/zulu/")), "the previewed stream is never fetched");
    ok("hovering another channel's preview changes nothing");

    // Chrome suspends an idle worker; here it is killed outright.
    const cdp = await ctx.newCDPSession(popup);
    const before = await buffered("alpha");
    await cdp.send("ServiceWorker.enable");
    await cdp.send("ServiceWorker.stopAllWorkers");
    await sleep(3000);
    assert.deepStrictEqual(await names(), ["alpha", "bravo", "charlie"]);
    assert.ok(await buffered("alpha") >= before + 2, "recording went on without the worker");
    ok("recording continues while the service worker is dead, and it finds everything again");

    await popup.evaluate(tabId => chrome.runtime.sendMessage({ target: "background", type: "stop-capture", tabId }),
      (await status()).sessions.find(s => s.streamer === "charlie").tabId);
    await cdp.send("ServiceWorker.stopAllWorkers");
    await sleep(4000);
    assert.deepStrictEqual(await names(), ["alpha", "bravo"]);
    ok("a stream stopped by hand stays stopped, even after a worker restart");
    await charlie.close();

    outage.add("bravo");
    const held = await buffered("bravo");
    await until(async () => (await status()).sessions.find(s => s.streamer === "bravo").stats.reconnecting, "reconnecting state");
    await sleep(7000);
    assert.ok((await names()).includes("bravo"), "still recording after the old six-second limit");
    outage.delete("bravo");
    await until(async () => await buffered("bravo") > held + 3, "recovery", 20000);
    assert.ok(!(await status()).sessions.find(s => s.streamer === "bravo").stats.reconnecting);
    ok("an outage of the stream server is ridden out and recording resumes");

    const clipsBefore = (await status()).history.length;
    await alpha.evaluate(() => go("delta"));
    await until(async () => (await names()).join() === "bravo,delta", "following the page to the next channel");
    await until(async () => (await status()).history.length === clipsBefore + 1, "alpha's remainder");
    const [last] = (await status()).history;
    assert.strictEqual(last.streamer, "alpha");
    assert.strictEqual((await status()).sessions.find(s => s.streamer === "delta").stats.quality, "360p", "opened through its master playlist");
    ok("changing channel without a page load saves the old stream and records the new one");

    // The saved bravo footage spans the outage: it must still play cleanly.
    await bravo.close();
    await until(async () => (await status()).history.some(c => c.streamer === "bravo" && c.local === "saved"), "bravo's remainder");
    const { filename } = (await status()).history.find(c => c.streamer === "bravo");
    const items = await popup.evaluate(() => chrome.downloads.search({ state: "complete" }));
    assert.ok(items.length >= 3 && filename.endsWith(".mp4"));
    for (const item of items) {
      const errors = spawnSync("ffmpeg", ["-v", "error", "-i", item.filename, "-f", "null", "-"]).stderr.toString().trim();
      assert.strictEqual(errors, "", "decodes cleanly");
      const pts = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time", "-of", "csv=p=0", item.filename])
        .toString().trim().split("\n").map(Number).sort((a, b) => a - b);
      assert.ok(Math.max(...pts.slice(1).map((t, i) => t - pts[i])) < 0.06, "no frozen stretch where footage was missing");
    }
    ok("every saved clip, including the one across the outage, plays straight through");

    await popup.evaluate(async () => { for (const t of await chrome.tabs.query({ url: "*://www.twitch.tv/*" })) await chrome.tabs.remove(t.id); });
    await until(async () => (await names()).length === 0, "everything stopped");
    ok("closing the tabs ends every recording");
  } finally {
    await ctx.close().catch(() => {});
    server.close();
    fs.rmSync(WORK, { recursive: true, force: true });
  }
  console.log(`\n${passed} resilience checks passed`);
})().catch(e => { console.error(e); process.exit(1); });
