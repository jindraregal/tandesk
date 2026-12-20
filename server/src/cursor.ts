import { path } from "ghost-cursor";
import { overshoot } from "ghost-cursor/lib/math.js";

/**
 * Pointer movement by ghost-cursor (MIT, github.com/Xetera/ghost-cursor), the owner's choice per
 * desktop. Paths, Fitts-law speed, overshoot and the random point in a target are the library's own;
 * its GhostCursor class drives Puppeteer's CDP client, so the few lines that sequence a move, a
 * click and a scroll are mirrored here with its defaults and drive xdotool or Playwright instead.
 */

export type Point = { x: number; y: number };
export type Box = Point & { width: number; height: number };

export type MouseOptions = {
  /** Glide to a target before clicking (Tandesk's switch); off = jump straight there, as before. */
  smooth: boolean;
  /** ghost-cursor moveSpeed; null = random per move (its default). */
  moveSpeed: number | null;
  /** Distance in px above which the pointer overshoots and comes back. */
  overshootThreshold: number;
  /** 0 = anywhere in the target, 100 = always its center. */
  paddingPercentage: number;
  /** ms before pressing. */
  hesitate: number;
  /** ms between press and release. */
  waitForClick: number;
  /** ms to wait after a click. */
  moveDelay: number;
  /** Wait a random 0..moveDelay instead. */
  randomizeMoveDelay: boolean;
  /** 1–100, 100 = instant. */
  scrollSpeed: number;
  /** ms to wait after scrolling. */
  scrollDelay: number;
  /** Tries to land on a target that moved while the pointer was on its way. */
  maxTries: number;
};

/** ghost-cursor 1.4.4's defaults (MoveOptions, ClickOptions, ScrollOptions), smooth on. */
export const MOUSE_DEFAULTS: MouseOptions = {
  smooth: true,
  moveSpeed: null,
  overshootThreshold: 500,
  paddingPercentage: 0,
  hesitate: 0,
  waitForClick: 0,
  moveDelay: 2000,
  randomizeMoveDelay: true,
  scrollSpeed: 100,
  scrollDelay: 200,
  maxTries: 10,
};

const LIMITS: Record<Exclude<keyof MouseOptions, "smooth" | "randomizeMoveDelay" | "moveSpeed">, [number, number]> = {
  overshootThreshold: [0, 10_000],
  paddingPercentage: [0, 100],
  hesitate: [0, 10_000],
  waitForClick: [0, 10_000],
  moveDelay: [0, 10_000],
  scrollSpeed: [1, 100],
  scrollDelay: [0, 10_000],
  maxTries: [1, 50],
};

/** Stored options over the defaults; anything unknown or out of range falls back to the default. */
export function mouseOptions(stored: string | null | undefined): MouseOptions {
  let raw: Record<string, unknown> = {};
  try {
    raw = stored ? JSON.parse(stored) : {};
  } catch {}
  return mergeMouse(MOUSE_DEFAULTS, raw, false);
}

/** Apply a change; strict = throw on a bad value instead of ignoring it. */
export function mergeMouse(base: MouseOptions, change: Record<string, unknown>, strict = true): MouseOptions {
  const out = { ...base };
  const bad = (k: string, why: string) => {
    if (strict) throw new RangeError(`${k} ${why}`);
  };
  for (const [k, v] of Object.entries(change ?? {})) {
    if (v === undefined) continue;
    if (k === "smooth" || k === "randomizeMoveDelay") {
      if (typeof v === "boolean") out[k] = v;
      else bad(k, "must be true or false");
    } else if (k === "moveSpeed") {
      if (v === null) out.moveSpeed = null;
      else if (typeof v === "number" && v > 0 && v <= 100) out.moveSpeed = v;
      else bad(k, "must be from 0.1 to 100, or null for random");
    } else if (k in LIMITS) {
      const [lo, hi] = LIMITS[k as keyof typeof LIMITS];
      if (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi) out[k as keyof typeof LIMITS] = v;
      else bad(k, `must be a number from ${lo} to ${hi}`);
    } else bad(k, "is not a mouse option");
  }
  return out;
}

/** Only what differs from the defaults, for storage. */
export function mouseDiff(o: MouseOptions): Partial<MouseOptions> {
  return Object.fromEntries(Object.entries(o).filter(([k, v]) => MOUSE_DEFAULTS[k as keyof MouseOptions] !== v));
}

/** ghost-cursor's getRandomBoxPoint (not exported there). */
export function boxPoint({ x, y, width, height }: Box, paddingPercentage: number): Point {
  const p = paddingPercentage > 0 && paddingPercentage <= 100 ? paddingPercentage : 0;
  const pw = (width * p) / 100, ph = (height * p) / 100;
  return { x: x + pw / 2 + Math.random() * (width - pw), y: y + ph / 2 + Math.random() * (height - ph) };
}

const OVERSHOOT_SPREAD = 10;
const OVERSHOOT_RADIUS = 120;

/**
 * The points from `from` to `to`: GhostCursor.move for a target box (overshoot past the threshold,
 * then back with a tight spread), GhostCursor.moveTo for a bare point.
 */
export function route(from: Point, to: Point, o: MouseOptions, box?: Box): Point[] {
  const opts = o.moveSpeed == null ? {} : { moveSpeed: o.moveSpeed };
  if (box && Math.hypot(to.x - from.x, to.y - from.y) > o.overshootThreshold) {
    const past = overshoot(to, OVERSHOOT_RADIUS);
    return [...path(from, past, opts), ...path(past, { ...box, ...to }, { ...opts, spreadOverride: OVERSHOOT_SPREAD })];
  }
  return path(from, to, opts);
}

/**
 * ghost-cursor sends each point as its own CDP event, as fast as they go out; xdotool gets a short
 * pause per point instead, about a 120 Hz mouse, so the step count (the library's Fitts-law speed)
 * sets how long the move takes.
 */
export const STEP_MS = 8;

/** xdotool arguments that walk the points (clamped to the screen) and end on the last one. */
export function walkArgs(points: Point[], screen?: { width: number; height: number }): string[] {
  const fit = (v: number, max?: number) => String(Math.round(Math.max(0, max ? Math.min(max - 1, v) : v)));
  const out: string[] = [];
  let last = "";
  for (const p of points) {
    const at = `${fit(p.x, screen?.width)} ${fit(p.y, screen?.height)}`;
    if (at === last) continue;
    last = at;
    out.push("mousemove", ...at.split(" "), "sleep", (STEP_MS / 1000).toFixed(3));
  }
  return out;
}

/** The pause after a click. */
export const afterClick = (o: MouseOptions) => o.moveDelay * (o.randomizeMoveDelay ? Math.random() : 1);

/** GhostCursor.scroll: the wheel deltas (px) that cover `delta`, scrollSpeed px per step (100 = one step). */
export function scrollSteps(delta: Point, scrollSpeed: number): Point[] {
  const speed = Math.min(100, Math.max(1, scrollSpeed));
  const xDir = delta.x < 0 ? -1 : 1, yDir = delta.y < 0 ? -1 : 1;
  const dx = Math.abs(delta.x), dy = Math.abs(delta.y);
  const xLonger = dx > dy;
  const [longer, shorter] = xLonger ? [dx, dy] : [dy, dx];
  if (!longer) return [];
  const EXP_SCALE_START = 90;
  const step = speed < EXP_SCALE_START ? speed : ((speed - EXP_SCALE_START) * (longer - EXP_SCALE_START)) / (100 - EXP_SCALE_START) + EXP_SCALE_START;
  const n = Math.max(1, Math.floor(longer / step));
  const out: Point[] = [];
  for (let i = 0; i < n; i++) {
    let l = n === 1 ? longer : step, s = Math.floor(shorter / n);
    if (i === n - 1 && n > 1) (l += longer % step, s += shorter % n);
    if (n === 1) s = shorter;
    out.push(xLonger ? { x: l * xDir, y: s * yDir } : { x: s * xDir, y: l * yDir });
  }
  return out;
}
