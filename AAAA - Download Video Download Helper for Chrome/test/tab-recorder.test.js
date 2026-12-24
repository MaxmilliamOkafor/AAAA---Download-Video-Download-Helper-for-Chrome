// Cropping arithmetic of the tab recorder.
// Run: node test/tab-recorder.test.js
const assert = require("assert");
const { scpOutputSize, scpDrawPlan } = require("../offscreen/tab-recorder.js");
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };

const cap = { width: 1920, height: 1080 };
const player = (x, y, width, height, native = { width: 1920, height: 1080 }) =>
  ({ found: true, rect: { x, y, width, height }, viewport: { width: 1280, height: 720 }, native });
const frame = { frameWidth: 1920, frameHeight: 1080 };

test("the file takes the video's own resolution, within the cap", () => {
  assert.deepStrictEqual(scpOutputSize({ ...frame, geometry: player(0, 50, 900, 506), cap }), { width: 1920, height: 1080 });
  assert.deepStrictEqual(scpOutputSize({ ...frame, geometry: player(0, 50, 900, 506, { width: 3840, height: 2160 }), cap }), { width: 1920, height: 1080 });
  assert.deepStrictEqual(scpOutputSize({ ...frame, geometry: player(0, 50, 900, 506, { width: 1280, height: 720 }), cap }), { width: 1280, height: 720 });
});

test("portrait and unknown sizes work, always with even dimensions", () => {
  const portrait = scpOutputSize({ ...frame, geometry: player(400, 0, 405, 720, { width: 1080, height: 1920 }), cap });
  assert.deepStrictEqual(portrait, { width: 608, height: 1080 });
  const unknown = scpOutputSize({ frameWidth: 1279, frameHeight: 719, geometry: player(10, 10, 333, 187, null), cap });
  assert.ok(unknown.width % 2 === 0 && unknown.height % 2 === 0, JSON.stringify(unknown));
  assert.deepStrictEqual(scpOutputSize({ ...frame, geometry: null, cap }), { width: 1920, height: 1080 });
});

test("the crop never reaches outside the player or the frame", () => {
  for (let i = 0; i < 2000; i++) {
    const r = () => Math.random();
    const g = player(r() * 700 - 50, r() * 400 - 50, 100 + r() * 700, 60 + r() * 400);
    const p = scpDrawPlan({ ...frame, geometry: g, width: 1920, height: 1080 });
    const k = 1.5;
    assert.ok(p.sx >= 0 && p.sy >= 0 && p.sw >= 2 && p.sh >= 2);
    assert.ok(p.sx + p.sw <= 1920 && p.sy + p.sh <= 1080, "inside the frame");
    assert.ok(p.sx >= Math.min(1918, g.rect.x * k) - 1e-6 && p.sx + p.sw <= (g.rect.x + g.rect.width) * k + 1e-6, "inside the player");
    assert.ok(p.dx >= 0 && p.dy >= 0 && p.dx + p.dw <= 1920 && p.dy + p.dh <= 1080, "inside the picture");
  }
});

test("a player of another shape is fitted, not stretched", () => {
  const p = scpDrawPlan({ ...frame, geometry: player(0, 0, 600, 600), width: 1920, height: 1080 });
  assert.deepStrictEqual([p.dw, p.dh, p.dx, p.dy], [1080, 1080, 420, 0]);
});

console.log(`\n${passed} tab recorder tests passed`);
