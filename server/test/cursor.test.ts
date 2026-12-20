import { test } from "node:test";
import assert from "node:assert/strict";
import { MOUSE_DEFAULTS, boxPoint, mergeMouse, mouseDiff, mouseOptions, route, scrollSteps, walkArgs } from "../src/cursor.ts";

test("mouse options: ghost-cursor defaults, stored differences, strict changes", () => {
  assert.deepEqual(mouseOptions(null), MOUSE_DEFAULTS);
  assert.equal(MOUSE_DEFAULTS.smooth, true);
  assert.equal(mouseOptions('{"moveDelay":0,"bogus":1}').moveDelay, 0);
  assert.equal(mouseOptions("not json").overshootThreshold, 500);
  const o = mergeMouse(MOUSE_DEFAULTS, { paddingPercentage: 100, moveSpeed: null });
  assert.deepEqual(mouseDiff(o), { paddingPercentage: 100 });
  assert.throws(() => mergeMouse(MOUSE_DEFAULTS, { scrollSpeed: 0 }), /scrollSpeed/);
  assert.throws(() => mergeMouse(MOUSE_DEFAULTS, { warp: true }), /not a mouse option/);
});

test("boxPoint stays in the box; padding 100 is the center", () => {
  const box = { x: 10, y: 20, width: 100, height: 40 };
  for (let i = 0; i < 200; i++) {
    const p = boxPoint(box, 0);
    assert.ok(p.x >= 10 && p.x <= 110 && p.y >= 20 && p.y <= 60);
  }
  assert.deepEqual(boxPoint(box, 100), { x: 60, y: 40 });
});

test("route ends on the target, overshoots only past the threshold", () => {
  const box = { x: 1000, y: 700, width: 20, height: 20 };
  for (let i = 0; i < 20; i++) {
    const far = route({ x: 0, y: 0 }, { x: 1010, y: 710 }, MOUSE_DEFAULTS, box);
    assert.deepEqual({ x: Math.round(far.at(-1)!.x), y: Math.round(far.at(-1)!.y) }, { x: 1010, y: 710 });
    const near = route({ x: 900, y: 700 }, { x: 1010, y: 710 }, MOUSE_DEFAULTS, box);
    assert.ok(near.length >= 2);
    assert.ok(near.every((p) => p.x >= 0 && p.y >= 0));
  }
  const args = walkArgs([{ x: -5, y: 3000 }, { x: -4, y: 3001 }, { x: 50, y: 60 }], { width: 1920, height: 1080 });
  assert.deepEqual(args, ["mousemove", "0", "1079", "sleep", "0.008", "mousemove", "50", "60", "sleep", "0.008"]);
});

test("scrollSteps covers the distance; 100 is one step", () => {
  assert.deepEqual(scrollSteps({ x: 0, y: 450 }, 100), [{ x: 0, y: 450 }]);
  const steps = scrollSteps({ x: 0, y: -450 }, 40);
  assert.equal(steps.length, 11);
  assert.equal(steps.reduce((s, p) => s + p.y, 0), -450);
  assert.deepEqual(scrollSteps({ x: 0, y: 0 }, 50), []);
});
