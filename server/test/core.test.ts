// Desktop lifecycle in core with Docker stubbed out: what a deleted desktop leaves behind for a
// new one of the same name (nothing), and requests that outlive the desktop they were about.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { createCore, UserError } from "../src/core.ts";
import { openDb } from "../src/db.ts";
import { createPush } from "../src/push.ts";

const closers: (() => void)[] = [];
after(() => closers.forEach((close) => close()));

/** track: a created desktop counts as running (for the resource budget). */
function boot(over: { leftover?: boolean; cpus?: number; track?: boolean } = {}) {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "tandesk-core-")), ADMIN_PASSWORD: "x", PUBLIC_URL: "https://tandesk.test" });
  const db = openDb(config.dataDir);
  closers.push(() => db.raw.close());
  const calls: string[] = [];
  const running = new Set<string>();
  const docker = {
    image: { state: "ready" },
    states: async () => new Map([...running].map((vm) => [vm, "running"])),
    hostResources: async () => ({ cpus: over.cpus ?? 16, memoryBytes: 64 * 1024 ** 3 }),
    remove: async (vm: string, strict = false) => {
      calls.push(`remove ${vm}${strict ? " strict" : ""}`);
      if (strict && over.leftover) throw new Error("still there: /data/homes/pc-one");
    },
    homeKindFor: async () => "dir",
    create: async (vm: string) => {
      calls.push(`create ${vm}`);
      if (over.track) running.add(vm);
    },
    exec: async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
  } as any;
  const core = createCore(config, db, docker, createPush(config, db));
  return { core, db, calls };
}

const owner = { sessionId: "s1", label: "claude-a" };
const other = { sessionId: "s2", label: "claude-b" };

test("a new desktop with a deleted one's name gets none of its files, keys or approvals", async () => {
  const { core, db, calls } = boot();
  const first = await core.createVm(owner, "pc-one", "small");
  const asked = await core.requestAccess(other, "pc-one", "help with a form");
  assert.equal(asked.status, "pending");
  const third = { sessionId: "s3", label: "claude-c" };
  const granted = await core.requestAccess(third, "pc-one", "read a page");
  await core.decideApproval((granted as any).approvalId, true); // approved, key not collected yet

  await core.deleteVm("pc-one", "you");
  calls.length = 0;
  await new Promise((r) => setTimeout(r, 5));
  const second = await core.createVm(owner, "pc-one", "small");

  assert.deepEqual(calls, ["remove pc-one strict", "create pc-one"], "leftovers of the old desktop are cleared before the new one starts");
  await assert.rejects(core.authorizeNoStart({ sessionId: "s9", label: "x" }, "pc-one", first.key), /not valid/);
  assert.equal((await core.authorizeNoStart({ sessionId: "s9", label: "x" }, "pc-one", second.key)).name, "pc-one");
  // The session that created the old desktop has access to the new one only through its new key.
  assert.equal(core.hasSessionAccess(other, "pc-one"), false);
  const rows = db.all<{ status: string; issued_key: string | null }>("SELECT status, issued_key FROM approvals WHERE vm = 'pc-one'");
  assert.ok(rows.every((r) => r.status !== "pending"), "open requests lapsed with the old desktop");
  assert.ok(rows.every((r) => r.issued_key === null), "no uncollected key is handed out later");
  assert.equal((await core.waitApproval(third, (granted as any).approvalId, 0)).key, undefined);
});

test("a request about a deleted desktop can't be approved for a new one of the same name", async () => {
  const { core, db } = boot();
  await core.createVm(owner, "pc-one", "small");
  // A request left pending from before the current desktop existed (e.g. written by an older version).
  db.run("INSERT INTO approvals (id, kind, vm, requester, reason, created_at) VALUES ('apr_old', 'root', 'pc-one', 'claude-b', 'x', 1)");
  await assert.rejects(core.decideApproval("apr_old", true), (e: Error) => e instanceof UserError && /lapsed/.test(e.message));
  assert.equal(db.get<{ status: string }>("SELECT status FROM approvals WHERE id = 'apr_old'")!.status, "expired");
  assert.equal(core.getVm("pc-one")!.root, 0);
});

test("create refuses a name whose old files can't be removed, and leaves no desktop behind", async () => {
  const { core, calls } = boot({ leftover: true });
  await assert.rejects(core.createVm(owner, "pc-one", "small"), (e: Error) => e instanceof UserError && /Pick another name/.test(e.message));
  assert.equal(core.getVm("pc-one"), undefined);
  assert.ok(!calls.includes("create pc-one"));
});

test("a size that can never fit the budget is refused with the settings that raise it", async () => {
  const { core } = boot({ cpus: 2 }); // 30% of 2 CPUs leaves no whole CPU for any desktop
  await assert.rejects(core.createVm(owner, "pc-big", "small"), (e: Error) =>
    /more than this server allows all desktops together.*Raise RESOURCE_CPU_PERCENT in Tandesk's \.env\.$/s.test(e.message) && !/Use size/.test(e.message));
});

test("a full budget suggests a size only when one fits, and always the setting that raises it", async () => {
  const { core } = boot({ cpus: 8, track: true }); // 30% of 8 CPUs: 2 CPUs, room for two small desktops
  await core.createVm(owner, "pc-one", "small");
  await assert.rejects(core.createVm(owner, "pc-two", "medium"), (e: Error) =>
    /budget full.*Stop a desktop you don't need, use size small, or raise RESOURCE_CPU_PERCENT in Tandesk's \.env\.$/s.test(e.message));
  await core.createVm(owner, "pc-two", "small");
  await assert.rejects(core.createVm(owner, "pc-three", "small"), (e: Error) =>
    /budget full.*Stop a desktop you don't need, or raise RESOURCE_CPU_PERCENT in Tandesk's \.env\.$/s.test(e.message));
});

// ---- strict egress ----------------------------------------------------------

/** Docker stubbed for proxy work: records execs and files, answers the IP echo with `ip.now`. */
function egressBoot() {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "tandesk-egress-")), ADMIN_PASSWORD: "x", PUBLIC_URL: "https://tandesk.test" });
  const db = openDb(config.dataDir);
  closers.push(() => db.raw.close());
  const ip = { now: "185.115.9.190" };
  const execs: string[] = [];
  const files = new Map<string, string>();
  const ok = (out = "") => ({ exitCode: 0, stdout: Buffer.from(out), stderr: Buffer.alloc(0) });
  const docker = {
    image: { state: "ready" },
    states: async () => new Map([["pc-bet", "running"]]),
    state: async () => "running",
    hostResources: async () => ({ cpus: 16, memoryBytes: 64 * 1024 ** 3 }),
    remove: async () => {},
    homeKindFor: async () => "dir",
    create: async () => {},
    outdated: async () => null,
    restart: async () => void execs.push("docker restart"),
    putFile: async (_vm: string, path: string, data: Buffer) => void files.set(path, data.toString()),
    exec: async (_vm: string, cmd: string[]) => {
      execs.push(cmd.join(" "));
      if (cmd[0] === "curl" && cmd.includes("http://127.0.0.1:3128")) return ip.now ? ok(ip.now + "\n") : { exitCode: 28, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      return ok();
    },
  } as any;
  const pushed: { title: string; body: string }[] = [];
  const push = { send: async (m: any) => void pushed.push(m) } as any;
  const core = createCore(config, db, docker, push, { serverIp: async () => "188.40.59.228" });
  return { core, db, ip, execs, files, pushed };
}

test("a strict desktop never takes the route's fallback; a new desktop with a proxy is strict", async () => {
  const { core, files } = egressBoot();
  await core.saveEgress("home", "socks5://10.0.16.1:1080", true);
  const { vm } = await core.createVm(owner, "pc-bet", "small", "home");
  assert.equal(vm.proxy_strict, 1);
  assert.deepEqual(JSON.parse(files.get("/etc/tandesk/gost.json")!).chains[0].hops[0].nodes.map((n: any) => n.name), ["upstream"]);
  await core.applyProxy("pc-bet", "home", false);
  assert.deepEqual(JSON.parse(files.get("/etc/tandesk/gost.json")!).chains[0].hops[0].nodes.map((n: any) => n.name), ["upstream", "direct"]);
  await core.applyProxy("pc-bet", "home"); // not given: unchanged
  assert.equal(core.getVm("pc-bet")!.proxy_strict, 0);
  await assert.rejects(core.applyProxy("pc-bet", null, true), UserError);
  await core.applyProxy("pc-bet", null);
  assert.equal(core.getVm("pc-bet")!.proxy_strict, 0, "no proxy, nothing to be strict about");
});

test("a strict desktop leaving from the server's IP is cut off and the owner told once; it comes back when the check passes", async () => {
  const { core, db, ip, execs, pushed } = egressBoot();
  await core.saveEgress("home", "socks5://10.0.16.1:1080", true);
  await core.createVm(owner, "pc-bet", "small", "home");
  assert.equal((await core.checkEgress("pc-bet"))!.status, "ok");

  ip.now = "188.40.59.228"; // say the upstream itself now leads out of the data center
  execs.length = 0;
  const bad = await core.checkEgress("pc-bet");
  assert.deepEqual([bad!.status, bad!.public_ip], ["blocked", "188.40.59.228"]);
  assert.ok(execs.includes("supervisorctl stop gost"), "the local proxy is stopped, the firewall lets nothing else out");
  assert.equal(pushed.length, 1);
  assert.match(pushed[0].title, /pc-bet: offline/);
  await core.checkEgress("pc-bet");
  assert.equal(pushed.length, 1, "no repeat while it stays blocked");

  ip.now = "185.115.9.190";
  await core.applyProxy("pc-bet", "home");
  assert.equal((await core.checkEgress("pc-bet"))!.status, "ok");
  const actions = db.all<{ action: string }>("SELECT action FROM events WHERE vm = 'pc-bet' AND action LIKE 'egress%' ORDER BY id").map((e) => e.action);
  assert.deepEqual(actions, ["egress ok", "egress blocked", "egress ok"]);
  assert.equal((await core.listVms())[0].egress!.status, "ok");
});

test("strict and proxy down: offline and notified; not strict: the fallback is only logged", async () => {
  const { core, ip, execs, pushed } = egressBoot();
  await core.saveEgress("home", "socks5://10.0.16.1:1080", true);
  await core.createVm(owner, "pc-bet", "small", "home");
  ip.now = "";
  assert.equal((await core.checkEgress("pc-bet"))!.status, "down");
  assert.equal(pushed.length, 1);

  await core.applyProxy("pc-bet", "home", false);
  ip.now = "188.40.59.228";
  execs.length = 0;
  assert.equal((await core.checkEgress("pc-bet"))!.status, "direct");
  assert.ok(!execs.includes("supervisorctl stop gost"));
  assert.equal(pushed.length, 1);
});

test("a restart sets the proxy again and checks the public IP", async () => {
  const { core, ip, execs } = egressBoot();
  await core.saveEgress("home", "socks5://10.0.16.1:1080", true);
  await core.createVm(owner, "pc-bet", "small", "home");
  ip.now = "188.40.59.228";
  execs.length = 0;
  await core.power("pc-bet", "restart", "you");
  const after = execs.slice(execs.indexOf("docker restart"));
  assert.ok(after.some((c) => c.startsWith("/usr/local/bin/tandesk-proxy-reload strict")), "route applied again after the restart");
  for (let i = 0; i < 50 && !execs.includes("supervisorctl stop gost"); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(execs.includes("supervisorctl stop gost"), "the check after the restart caught the bypass");
});

test("a desktop is resized in place; growing a running one must fit the budget", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "tandesk-size-")), ADMIN_PASSWORD: "x", PUBLIC_URL: "https://tandesk.test", RESOURCE_CPU_PERCENT: "25" });
  const db = openDb(config.dataDir);
  closers.push(() => db.raw.close());
  const resized: string[] = [];
  const running = new Set<string>();
  const docker = {
    image: { state: "ready" },
    states: async () => new Map([...running].map((vm) => [vm, "running"])),
    state: async (vm: string) => (running.has(vm) ? "running" : "stopped"),
    hostResources: async () => ({ cpus: 16, memoryBytes: 64 * 1024 ** 3 }),
    remove: async () => {},
    homeKindFor: async () => "dir",
    create: async (vm: string) => void running.add(vm),
    resize: async (vm: string, size: string) => void resized.push(`${vm} ${size}`),
    exec: async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
  } as any;
  const core = createCore(config, db, docker, createPush(config, db));
  await core.createVm(owner, "pc-one", "small");
  await core.createVm(owner, "pc-two", "medium"); // 3 of 4 CPUs
  assert.deepEqual(await core.resizeVm("pc-one", "medium", "you"), { size: "medium", restart_needed: false });
  assert.deepEqual(resized, ["pc-one medium"]);
  assert.equal(core.getVm("pc-one")!.size, "medium");
  await assert.rejects(core.resizeVm("pc-one", "large", "you"), /budget full/);
  assert.equal(core.getVm("pc-one")!.size, "medium", "unchanged when refused");
  await assert.rejects(core.resizeVm("pc-one", "huge", "you"), UserError);
  running.delete("pc-two");
  await core.resizeVm("pc-two", "large", "you"); // stopped: no budget check now, start checks it
  assert.equal(core.getVm("pc-two")!.size, "large");
});

test("look: validated, stored, and a running desktop is rebuilt with it around its /home", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "tandesk-look-")), ADMIN_PASSWORD: "x", PUBLIC_URL: "https://tandesk.test" });
  const db = openDb(config.dataDir);
  closers.push(() => db.raw.close());
  const created: any[] = [];
  let state = "running";
  const docker = {
    image: { state: "ready" },
    states: async () => new Map([["pc-look", state]]),
    state: async () => state,
    hostResources: async () => ({ cpus: 16, memoryBytes: 64 * 1024 ** 3 }),
    remove: async () => {},
    homeKindFor: async () => "dir",
    create: async (_vm: string, _size: string, _home: string, look: any = {}) => { created.push({ screen: look.screen, timezone: look.timezone, language: look.language }); state = "running"; },
    stop: async () => void (state = "stopped"),
    removeContainer: async () => void (state = "missing"),
    exec: async () => ({ exitCode: 0, stdout: Buffer.from("ok"), stderr: Buffer.alloc(0) }),
  } as any;
  const core = createCore(config, db, docker, createPush(config, db));
  await core.createVm(owner, "pc-look", "small");
  await assert.rejects(core.setLook("pc-look", { timezone: "Mars/Olympus" }, "you"), /time zone/);
  await assert.rejects(core.setLook("pc-look", { screen: "99999x1" }, "you"), /Screen/);
  await assert.rejects(core.setLook("pc-look", { language: "cs CZ; rm -rf" }, "you"), /Language/);
  assert.equal(created.length, 1, "nothing rebuilt when refused");
  await core.setLook("pc-look", { timezone: "Europe/Prague", language: "cs-CZ", screen: "1920x1080" }, "you");
  assert.deepEqual(created.at(-1), { screen: "1920x1080", timezone: "Europe/Prague", language: "cs-CZ" });
  assert.equal(state, "running");
  await core.setLook("pc-look", { screen: "" }, "you");
  assert.deepEqual(created.at(-1), { screen: null, timezone: "Europe/Prague", language: "cs-CZ" }, "\"\" resets one field, the rest stay");
});

test("a handoff never expires; its link does, the signed-in app still opens it", async () => {
  const config = loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "tandesk-hnd-")), ADMIN_PASSWORD: "x", PUBLIC_URL: "https://tandesk.test" });
  const db = openDb(config.dataDir);
  closers.push(() => db.raw.close());
  const sent: any[] = [];
  const docker = { image: { state: "ready" }, states: async () => new Map(), state: async () => "running", hostResources: async () => ({ cpus: 16, memoryBytes: 64 * 1024 ** 3 }), remove: async () => {}, homeKindFor: async () => "dir", create: async () => {}, exec: async () => ({ exitCode: 0, stdout: Buffer.from("ok"), stderr: Buffer.alloc(0) }) } as any;
  const core = createCore(config, db, docker, { send: async (m: any) => void sent.push(m) } as any);
  await core.createVm(owner, "pc-wait", "small");
  const h = await core.requestHuman(owner, "pc-wait", "sign in");
  assert.equal(sent.at(-1).handoff, h.id, "the push carries the handoff for its Continue/Cancel buttons");
  assert.equal(core.peekHandoff(h.link.split("/h/")[1]), true, "a fresh link is alive");
  assert.equal(core.peekHandoff(h.link.split("/h/")[1]), true, "looking does not use it up");
  assert.equal(core.peekHandoff("nope"), false);
  db.run("UPDATE handoffs SET created_at = created_at - 86400000, expires_at = expires_at - 86400000 WHERE id = ?", h.id);
  await core.sweep();
  assert.equal(core.getHandoff(h.id)!.status, "pending", "a day later it still waits");
  assert.equal(core.redeemHandoff(h.link.split("/h/")[1]), null, "the old link no longer opens it");
  assert.equal(core.peekHandoff(h.link.split("/h/")[1]), false, "and HEAD says so");
  assert.ok(core.activateHandoff(h.id), "the app still does");
  core.finishHandoff(h.id, null);
  assert.equal((await core.waitHandoff(h.id, 0)).status, "done");
});
