import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign, verify } from "../src/crypto.ts";
import { tar } from "../src/tar.ts";
import { VM_NAME, gostConfig } from "../src/core.ts";
import { tailBuffer, within } from "../src/docker.ts";
import { keyArgs } from "../src/desktop.ts";

test("signed tokens round-trip and reject tampering/expiry", () => {
  const t = sign("k", "file", { a: 1 }, 60);
  assert.equal(verify<{ a: number }>("k", "file", t)?.a, 1);
  assert.equal(verify("other", "file", t), null);
  assert.equal(verify("k", "file", t.replace(/.$/, (c) => (c === "A" ? "B" : "A"))), null);
  assert.equal(verify("k", "file", sign("k", "file", { a: 1 }, -1)), null);
});

test("a signed token only passes as the type it was signed for", () => {
  const file = sign("k", "file", { vm: "x" }, 60);
  assert.equal(verify("k", "ui", file), null);
  assert.equal(verify("k", "handoff", file), null);
  // The type can't be chosen through the payload.
  assert.equal(verify("k", "ui", sign("k", "file", { t: "ui" }, 60)), null);
});

test("key combos can't smuggle other xdotool commands", () => {
  assert.deepEqual(keyArgs("ctrl+l"), ["ctrl+l"]);
  assert.deepEqual(keyArgs(" ctrl+a  BackSpace "), ["ctrl+a", "BackSpace"]);
  assert.deepEqual(keyArgs("ccaron shift+Tab F5 KP_Enter"), ["ccaron", "shift+Tab", "F5", "KP_Enter"]);
  // xdotool runs any later argument that names a command (exec, type, ...) as that command.
  for (const bad of ["a exec xterm", "EXEC", "Type", "ctrl+l;rm", "--window 1", "ctrl+", "", "a ".repeat(31)]) {
    assert.throws(() => keyArgs(bad), /key combo/, JSON.stringify(bad));
  }
});

test("exec output keeps only its tail", () => {
  const small = tailBuffer(10);
  small.push(Buffer.from("abc"));
  assert.deepEqual(small.end(), { data: Buffer.from("abc"), cut: false });
  const big = tailBuffer(10);
  for (const part of ["0123456", "789abcd", "efghij", "klm"]) big.push(Buffer.from(part));
  const { data, cut } = big.end();
  assert.equal(data.toString(), "defghijklm");
  assert.equal(cut, true);
  const one = tailBuffer(4);
  one.push(Buffer.from("0123456789"));
  assert.deepEqual(one.end(), { data: Buffer.from("6789"), cut: true });
});

test("tar output is readable by system tar", () => {
  const dir = mkdtempSync(join(tmpdir(), "tandesk-tar-"));
  const long = `${"d".repeat(80)}/${"f".repeat(60)}.txt`;
  writeFileSync(join(dir, "a.tar"), tar([{ name: "hello.txt", data: Buffer.from("hi") }, { name: long, data: Buffer.from("deep") }]));
  execFileSync("tar", ["-xf", "a.tar"], { cwd: dir });
  assert.equal(readFileSync(join(dir, "hello.txt"), "utf8"), "hi");
  assert.equal(readFileSync(join(dir, long), "utf8"), "deep");
});

test("desktop names", () => {
  for (const ok of ["research", "a1b", "my-pc-2"]) assert.ok(VM_NAME.test(ok), ok);
  for (const bad of ["ab", "1abc", "Abc", "a_b", "abc-", "a".repeat(33)]) assert.ok(!VM_NAME.test(bad), bad);
});

test("gost config: direct, upstream, upstream with fallback", () => {
  assert.equal(JSON.parse(gostConfig()).chains, undefined);
  const up = JSON.parse(gostConfig("socks5://u:p%40ss@10.0.16.1:1080"));
  assert.deepEqual(up.chains[0].hops[0].nodes.map((n: any) => n.name), ["upstream"]);
  assert.equal(up.chains[0].hops[0].nodes[0].connector.auth.password, "p@ss");
  assert.equal(up.services[0].handler.retries, undefined);
  const fb = JSON.parse(gostConfig("socks5://10.0.16.1:1080", true));
  assert.deepEqual(fb.chains[0].hops[0].nodes.map((n: any) => n.connector.type), ["socks5", "direct"]);
  assert.equal(fb.chains[0].hops[0].selector.strategy, "fifo");
  assert.equal(fb.services[0].handler.retries, 1);
});

// ---- patching ---------------------------------------------------------------

import { DAY, HOUR, PATCH_SCRIPT, busyReason, jobDue, mayRestartChromium, parsePatchOutput, parseUpgradable, shouldStopSleeper, staleImage } from "../src/patching-rules.ts";
import { createPatching } from "../src/patching.ts";

test("a container is outdated only when the tag points at a different, known image", () => {
  assert.equal(staleImage("sha256:old", "sha256:new"), true);
  assert.equal(staleImage("sha256:same", "sha256:same"), false);
  assert.equal(staleImage("sha256:old", null), false, "image missing or still building: start on what it has");
  assert.equal(staleImage("sha256:old", undefined), false);
});

test("apt simulation output -> package names", () => {
  const out = "Reading package lists...\nInst libbrotli1 [1.1.0-2] (1.1.0-2+deb13u1 Debian-Security:13/stable-security [amd64])\nConf libbrotli1 (x)\nInst chromium [1] (2 Debian:13 [amd64])\n";
  assert.deepEqual(parseUpgradable(out), ["libbrotli1", "chromium"]);
  assert.deepEqual(parseUpgradable("0 upgraded, 0 newly installed"), []);
});

test("jobs: due when never run or period passed; 0 disables; failures retry within the hour", () => {
  const now = 100 * DAY;
  assert.equal(jobDue(null, 24, now), true);
  assert.equal(jobDue(now - 23 * HOUR, 24, now), false);
  assert.equal(jobDue(now - 24 * HOUR, 24, now), true);
  assert.equal(jobDue(null, 0, now), false);
  assert.equal(jobDue(now - 90 * DAY, 0, now), false);
  assert.equal(jobDue(now - 30 * 60_000, 24, now, true), false);
  assert.equal(jobDue(now - 61 * 60_000, 24, now, true), true);
  assert.equal(jobDue(now - 30 * 60_000, 0.25, now, true), true, "a short period is not stretched to an hour");
});

test("busy desktops are left alone", () => {
  const idle = { inFlight: 0, controller: "agent" as const, viewers: 0, handoffAt: null };
  assert.equal(busyReason(idle), null);
  assert.match(busyReason({ ...idle, inFlight: 1 })!, /tool call/);
  assert.match(busyReason({ ...idle, controller: "human" })!, /human/);
  assert.match(busyReason({ ...idle, viewers: 1 })!, /watching/);
  assert.equal(busyReason({ ...idle, handoffAt: 0 }), null, "an open handoff does not hold back the upgrade");
  const now = 10 * HOUR;
  assert.equal(mayRestartChromium(idle, now - 6 * 60_000, now), true);
  assert.equal(mayRestartChromium(idle, now - 60_000, now), false, "used a minute ago");
  assert.equal(mayRestartChromium({ ...idle, viewers: 1 }, 0, now), false);
  assert.equal(mayRestartChromium({ ...idle, handoffAt: now - HOUR }, 0, now), false, "a sign-in may be half done");
  assert.equal(mayRestartChromium({ ...idle, handoffAt: 0 }, 0, DAY + 1), true, "a day-old handoff no longer blocks");
});

test("a desktop asleep too long on an outdated image gets stopped", () => {
  const now = 30 * DAY;
  assert.equal(shouldStopSleeper("image a → b", now - 8 * DAY, 7, now), true);
  assert.equal(shouldStopSleeper("image a → b", now - 6 * DAY, 7, now), false);
  assert.equal(shouldStopSleeper(null, now - 20 * DAY, 7, now), false, "current image: leave it asleep");
  assert.equal(shouldStopSleeper("image a → b", 0, 0, now), false, "0 disables");
});

test("patch script output markers", () => {
  assert.deepEqual(parsePatchOutput("TANDESK-UPGRADED 12\nTANDESK-CHROMIUM 140.0-1 141.0-1\n"), { upgraded: 12, chromiumChanged: true, chromiumStale: false });
  assert.deepEqual(parsePatchOutput("TANDESK-UPGRADED 0\nTANDESK-CHROMIUM 140.0-1 140.0-1\nTANDESK-STALE\n"), { upgraded: 0, chromiumChanged: false, chromiumStale: true });
  assert.equal(parsePatchOutput("TANDESK-CHROMIUM  \n").chromiumChanged, false, "chromium not installed");
  assert.match(PATCH_SCRIPT, /force-confold/);
  assert.match(PATCH_SCRIPT, /nice -n 19/);
});

function fakePatching(over: { state?: string; busy?: boolean; outdated?: string | null; lastActive?: number; exitCode?: number; stdout?: string; diskBytes?: number; stuck?: string; handoffAt?: number } = {}) {
  const calls: string[] = [];
  const events: string[] = [];
  const docker: any = {
    states: async () => new Map([...(over.stuck ? [[over.stuck, "running"] as const] : []), ["pc", over.state ?? "running"]]),
    state: async (vm: string) => {
      if (vm === over.stuck) throw new Error(`reading the state of "${vm}": no answer after 30 s.`);
      return over.state ?? "running";
    },
    outdated: async () => over.outdated ?? null,
    systemDiskBytes: async () => over.diskBytes ?? 0,
    unpause: async () => void calls.push("unpause"),
    exec: async (_vm: string, cmd: string[]) => {
      calls.push(cmd[0] === "sh" ? "patch" : cmd[0]);
      return { exitCode: cmd[0] === "sh" ? (over.exitCode ?? 0) : 0, stdout: Buffer.from(over.stdout ?? "TANDESK-UPGRADED 3\nTANDESK-CHROMIUM 1 1\n"), stderr: Buffer.alloc(0) };
    },
    refreshImage: async () => {
      calls.push("refreshImage");
      return { updated: false, packages: [] };
    },
  };
  const core: any = {
    getVm: () => ({ name: "pc" }),
    activity: () => ({ inFlight: over.busy ? 1 : 0, controller: "agent", viewers: 0, handoffAt: over.handoffAt ?? null, lastActiveAt: over.lastActive ?? 0 }),
    hold: (_n: string, fn: () => Promise<unknown>) => fn(),
    log: (_vm: string, _a: string, action: string) => void events.push(action),
    power: async (_n: string, action: string) => void calls.push(`power ${action}`),
  };
  const db: any = { get: () => undefined };
  const config: any = { imageRefreshHours: 24, asleepStopDays: 7, systemDiskGb: 5 };
  const browser: any = { shutdown: async () => void calls.push("browser.shutdown") };
  return { patching: createPatching(config, db, docker, core, browser), calls, events };
}

test("tick: patches a running desktop once, then checks the image", async () => {
  const { patching, calls, events } = fakePatching();
  await patching.tick();
  assert.deepEqual(calls, ["patch", "refreshImage"]);
  assert.ok(events.includes("patched"));
  calls.length = 0;
  await patching.tick();
  assert.deepEqual(calls, ["refreshImage"], "not patched again within the period");
});

test("tick: a desktop in use is skipped, a failure is logged and the image check still runs", async () => {
  const busy = fakePatching({ busy: true });
  await busy.patching.tick();
  assert.deepEqual(busy.calls, ["refreshImage"]);
  const bad = fakePatching({ exitCode: 100 });
  await bad.patching.tick();
  assert.ok(bad.events.includes("patch failed"));
  assert.deepEqual(bad.calls, ["patch", "refreshImage"]);
});

test("tick: a desktop that does not answer is logged and the others are still patched", async () => {
  const { patching, calls, events } = fakePatching({ stuck: "wedged" });
  await patching.tick();
  assert.deepEqual(events, ["patch failed", "patched", "checked"]);
  assert.deepEqual(calls, ["patch", "refreshImage"]);
  events.length = 0;
  await patching.tick();
  assert.ok(!events.includes("patch failed"), "the stuck one is tried again in about an hour, not every round");
});

test("tick: respects the system disk limit and restarts nothing when Chromium is unchanged", async () => {
  const full = fakePatching({ diskBytes: 6 * 1024 ** 3 });
  await full.patching.tick();
  assert.ok(full.events.includes("patch skipped"));
  assert.ok(!full.calls.includes("patch"));
});

test("tick: Chromium restarts after an upgrade only when idle", async () => {
  const stdout = "TANDESK-UPGRADED 2\nTANDESK-CHROMIUM 140 141\n";
  const quiet = fakePatching({ stdout, lastActive: 0 });
  await quiet.patching.tick();
  assert.deepEqual(quiet.calls.slice(0, 4), ["patch", "pgrep", "browser.shutdown", "supervisorctl"]);
  assert.ok(quiet.events.includes("chromium restarted"));
  const recent = fakePatching({ stdout, lastActive: Date.now() });
  await recent.patching.tick();
  assert.ok(!recent.calls.includes("browser.shutdown"), "used a moment ago: wait for a later tick");
  const asked = fakePatching({ stdout, handoffAt: Date.now() - HOUR });
  await asked.patching.tick();
  assert.ok(asked.events.includes("patched"), "an open handoff does not block the upgrade");
  assert.ok(!asked.calls.includes("browser.shutdown"), "but the browser waits for it");
  const forgotten = fakePatching({ stdout, handoffAt: Date.now() - 2 * DAY });
  await forgotten.patching.tick();
  assert.ok(forgotten.calls.includes("browser.shutdown"), "a forgotten handoff no longer blocks the restart");
});

test("tick: a long-asleep desktop on an outdated image is stopped, a current one is not", async () => {
  const old = fakePatching({ state: "paused", outdated: "image a → b", lastActive: Date.now() - 8 * DAY });
  await old.patching.tick();
  assert.deepEqual(old.calls.slice(0, 2), ["unpause", "power stop"]);
  const current = fakePatching({ state: "paused", outdated: null, lastActive: Date.now() - 30 * DAY });
  await current.patching.tick();
  assert.ok(!current.calls.includes("power stop"));
  const fresh = fakePatching({ state: "paused", outdated: "image a → b", lastActive: Date.now() - 1 * DAY });
  await fresh.patching.tick();
  assert.ok(!fresh.calls.includes("power stop"));
});

test("tick does nothing when disabled", async () => {
  const calls: string[] = [];
  const docker: any = { states: async () => void calls.push("states") };
  const config: any = { imageRefreshHours: 0, asleepStopDays: 7, systemDiskGb: 5 };
  await createPatching(config, { get: () => undefined } as any, docker, {} as any, {} as any).tick();
  assert.deepEqual(calls, []);
});

test("a Docker call that never answers is given up on", async () => {
  assert.equal(await within(1, "x", Promise.resolve(7)), 7);
  await assert.rejects(within(1, "x", Promise.reject(new Error("boom"))), /boom/);
  const never = new Promise<number>(() => {});
  await assert.rejects(within(0.05, 'waking "pc"', never), /waking "pc": no answer after 0.05 s/);
});
