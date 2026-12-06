// Keeps desktops patched without anyone acting. One job, run every few minutes, does whatever is due:
//   - the desktop image: if apt has upgrades in it, rebuild it (pull + no cache) under the same tag;
//   - running desktops: apt upgrade in place, then restart Chromium once it is idle if it changed;
//   - sleeping desktops: patched on wake; stopped after DESKTOP_ASLEEP_STOP_DAYS on an outdated image;
//   - stopped desktops: nothing here. `docker.outdated` sees their image is old and the next start
//     recreates the container around the kept /home.
// All work runs one thing at a time, never touches a desktop that is in use, and every action lands
// in the events log (per desktop; image actions under the pseudo-desktop "_image").
import type { BrowserApi } from "./browser.ts";
import type { Config } from "./config.ts";
import type { Core } from "./core.ts";
import type { Db, EventRow } from "./db.ts";
import type { DockerApi } from "./docker.ts";
import { HOUR, PATCH_SCRIPT, busyReason, jobDue, mayRestartChromium, parsePatchOutput, shortId, shouldStopSleeper } from "./patching-rules.ts";

export const IMAGE_EVENTS = "_image";
const TICK_MS = 10 * 60_000;
const BOOT_DELAY_MS = 90_000;
const WAKE_DELAY_MS = 30_000;

export function createPatching(config: Config, db: Db, docker: DockerApi, core: Core, browser: BrowserApi) {
  /** When each desktop was last patched (this process); a restart just patches once more. */
  const patchedAt = new Map<string, number>();
  /** Desktops whose Chromium binary changed and still runs the old one. */
  const chromiumStale = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  const note = (vm: string, action: string, detail = "") => {
    core.log(vm, "tandesk", action, detail, false);
    console.log(`[patching] ${vm}: ${action}${detail ? ` (${detail})` : ""}`);
  };
  const fail = (vm: string, action: string, err: unknown) => {
    const detail = String((err as Error)?.message ?? err).slice(0, 300);
    core.log(vm, "tandesk", action, detail, false);
    console.error(`[patching] ${vm}: ${action}: ${detail}`);
  };

  // ---- the image ----------------------------------------------------------

  const lastImageEvent = () =>
    db.get<EventRow>("SELECT * FROM events WHERE vm = ? AND action IN ('checked', 'refreshed', 'refresh failed') ORDER BY id DESC LIMIT 1", IMAGE_EVENTS);

  function imageDue(t: number) {
    const last = lastImageEvent();
    return jobDue(last?.at, config.imageRefreshHours, t, last?.action === "refresh failed");
  }

  async function refreshImage() {
    try {
      const r = await docker.refreshImage();
      if (r.skipped) return console.log(`[patching] image: skipped, ${r.skipped}`);
      if (r.updated) note(IMAGE_EVENTS, "refreshed", `${config.desktopImage ? "pulled" : `${r.packages.length} package upgrades`}: ${shortId(r.from!)} → ${shortId(r.to!)}; stopped desktops move on next start`);
      else note(IMAGE_EVENTS, "checked", config.desktopImage ? "already the latest" : "no package upgrades");
    } catch (err) {
      fail(IMAGE_EVENTS, "refresh failed", err); // the old image stays in use
    }
  }

  // ---- running desktops ---------------------------------------------------

  async function patchVm(name: string, why: string) {
    const gate = busyReason(core.activity(name));
    if (gate) return console.log(`[patching] ${name}: not now, ${gate}`);
    try {
      if ((await docker.state(name)) !== "running") return;
      const used = await docker.systemDiskBytes(name).catch(() => 0);
      if (config.systemDiskGb && used > config.systemDiskGb * 1024 ** 3) {
        patchedAt.set(name, Date.now());
        return note(name, "patch skipped", `system already holds ${(used / 1024 ** 3).toFixed(1)} GB (limit ${config.systemDiskGb} GB, DESKTOP_SYSTEM_DISK_GB)`);
      }
      const r = await core.hold(name, () => docker.exec(name, ["sh", "-c", PATCH_SCRIPT], { as: "root", timeoutSeconds: 1500 }));
      const out = r.stdout.toString() + r.stderr.toString();
      if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}: ${out.trim().split("\n").slice(-3).join(" | ")}`);
      patchedAt.set(name, Date.now());
      const p = parsePatchOutput(out);
      if (p.chromiumChanged || p.chromiumStale) chromiumStale.add(name);
      if (p.upgraded) note(name, "patched", `${p.upgraded} packages upgraded (${why})${p.chromiumChanged ? ", Chromium updated" : ""}`);
      else console.log(`[patching] ${name}: up to date`);
    } catch (err) {
      patchedAt.set(name, Date.now() - (config.imageRefreshHours - 1) * HOUR); // retry in about an hour
      fail(name, "patch failed", err);
    }
    await restartChromiumIfIdle(name);
  }

  /** Let a patched Chromium take over from the old binary once nobody is using the desktop. */
  async function restartChromiumIfIdle(name: string) {
    if (!chromiumStale.has(name)) return;
    const a = core.activity(name);
    if (!mayRestartChromium(a, a.lastActiveAt, Date.now())) return;
    if ((await docker.state(name)) !== "running") return;
    // Chromium closed by the human (or never opened) stays closed; it starts patched next time.
    const open = await docker.exec(name, ["pgrep", "-x", "chromium"], { as: "root", timeoutSeconds: 10 }).then((r) => r.exitCode === 0, () => false);
    if (!open) return void chromiumStale.delete(name);
    try {
      await core.hold(name, async () => {
        await browser.shutdown(name); // quits the way a window close does, so the session and cookies are saved
        await docker.exec(name, ["supervisorctl", "start", "chromium"], { as: "root", timeoutSeconds: 30 }); // RestoreOnStartup brings the tabs back
      });
      chromiumStale.delete(name);
      note(name, "chromium restarted", "to run the patched version; profile and tabs kept");
    } catch (err) {
      fail(name, "chromium restart failed", err);
    }
  }

  // ---- the job ------------------------------------------------------------

  let ticking = false;
  async function tick() {
    if (ticking || config.imageRefreshHours <= 0) return;
    ticking = true;
    try {
      const t = Date.now();
      const states = await docker.states();
      for (const [name, state] of states) {
        if (!core.getVm(name)) continue;
        try {
          if (state === "running") {
            if (jobDue(patchedAt.get(name), config.imageRefreshHours, t)) await serial(() => patchVm(name, "daily"));
            else await serial(() => restartChromiumIfIdle(name));
          } else if (state === "paused") {
            const reason = await docker.outdated(name).catch(() => null);
            const a = core.activity(name);
            if (shouldStopSleeper(reason, a.lastActiveAt, config.asleepStopDays, t)) {
              await serial(async () => {
                await docker.unpause(name);
                await core.power(name, "stop", "tandesk (asleep on an outdated image)");
                note(name, "stopped", `asleep over ${config.asleepStopDays} days on an outdated image (${reason}); it moves to the new image on next use`);
              }).catch((err) => fail(name, "stop failed", err));
            }
          }
        } catch (err) {
          // One desktop that does not answer must not keep the others from being patched.
          console.error(`[patching] ${name}: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
        }
      }
      if (imageDue(Date.now())) await serial(refreshImage);
    } catch (err) {
      console.error("[patching] tick:", err);
    } finally {
      ticking = false;
    }
  }

  /** A sleeping desktop woke: patch it in the background if it is due. */
  function onWake(name: string) {
    if (config.imageRefreshHours <= 0 || !jobDue(patchedAt.get(name), config.imageRefreshHours, Date.now())) return;
    setTimeout(() => void serial(() => patchVm(name, "on wake")).catch((e) => fail(name, "patch failed", e)), WAKE_DELAY_MS).unref();
  }

  function start() {
    if (config.imageRefreshHours <= 0) return console.log("[patching] off (DESKTOP_IMAGE_REFRESH_HOURS=0)");
    console.log(`[patching] every ${config.imageRefreshHours} h; asleep desktops on an outdated image stop after ${config.asleepStopDays || "never"} days`);
    setTimeout(() => void tick(), BOOT_DELAY_MS).unref();
    setInterval(() => void tick(), TICK_MS).unref();
  }

  return { start, tick, onWake, imageDue };
}

export type Patching = ReturnType<typeof createPatching>;
