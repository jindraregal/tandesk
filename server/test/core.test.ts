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
