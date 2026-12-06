// The HTTP layer against a real server on a free port, with Docker stubbed out: who counts as the
// signed-in owner, sign-in limits, and the headers every response carries.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { loadConfig } from "../src/config.ts";
import { createCore } from "../src/core.ts";
import { sign } from "../src/crypto.ts";
import { openDb } from "../src/db.ts";
import { createHttp } from "../src/http.ts";
import { createPush } from "../src/push.ts";
import { createTokens } from "../src/tokens.ts";
import { createSignIn } from "../src/signin.ts";
import { createVault } from "../src/vault.ts";

const PASSWORD = "correct horse battery";
const closers: (() => void)[] = [];
after(() => closers.forEach((close) => close()));

async function boot(dataDir = mkdtempSync(join(tmpdir(), "tandesk-http-")), password = PASSWORD, dockerOver: object = {}) {
  const config = loadConfig({ DATA_DIR: dataDir, ADMIN_PASSWORD: password, PUBLIC_URL: "https://tandesk.test" });
  const db = openDb(config.dataDir);
  const docker = { image: { state: "ready" }, states: async () => new Map(), hostResources: async () => ({ cpus: 4, memoryBytes: 8 * 1024 ** 3 }), ...dockerOver } as any;
  const push = createPush(config, db);
  const tokens = createTokens(config, db);
  const core = createCore(config, db, docker, push);
  const vault = createVault(db);
  const signin = createSignIn(db, core, {} as any, vault);
  const server = createHttp({ config, core, docker, desktop: {} as any, browser: {} as any, push, tokens, vault, signin });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  closers.push(() => (server.close(), server.closeAllConnections(), db.raw.close()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = (pw: string, headers: Record<string, string> = {}) =>
    fetch(`${url}/api/login`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ password: pw }) });
  const as = (cookie: string) => fetch(`${url}/api/tokens`, { headers: { cookie } });
  return { config, url, login, as, dataDir, core, db };
}

const cookieOf = (res: Response) => res.headers.get("set-cookie")!.split(";")[0];

test("only a sign-in cookie makes you the owner", async () => {
  const s = await boot();
  const ok = await s.login(PASSWORD);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("set-cookie")!, /HttpOnly; SameSite=Lax; .*Secure/);
  assert.equal((await s.as(cookieOf(ok))).status, 200);
  assert.equal((await s.as("")).status, 401);

  // Tokens Claude or a handoff guest can hold are signed with the same key. They must not pass.
  const key = s.config.secrets.signingKey;
  const fileLink = sign(key, "file", { vm: "x", path: "/home/tandesk/x", mode: "download", as: "agent" }, 900);
  const handoff = sign(key, "handoff", { id: "hnd_x", vm: "x" }, 7200);
  for (const forged of [fileLink, handoff, sign(key, "ui", {}, 60), sign(key, "file", { t: "ui" }, 60)]) {
    assert.equal((await s.as(`tandesk=${forged}`)).status, 401);
  }
});

test("changing the password signs every browser out", async () => {
  const first = await boot();
  const cookie = cookieOf(await first.login(PASSWORD));
  const second = await boot(first.dataDir, "a new password");
  assert.equal((await second.as(cookie)).status, 401);
  assert.equal((await second.as(cookieOf(await second.login("a new password")))).status, 200);
});

test("wrong passwords are limited per address and overall", async () => {
  const s = await boot();
  for (let i = 0; i < 10; i++) assert.equal((await s.login("nope", { "x-forwarded-for": "198.51.100.7" })).status, 401);
  assert.equal((await s.login(PASSWORD, { "x-forwarded-for": "198.51.100.7" })).status, 429);
  // A client that invents a new address for every try still runs into the overall limit.
  let status = 0;
  for (let i = 0; i < 195 && status !== 429; i++) status = (await s.login("nope", { "x-forwarded-for": `203.0.113.${i}` })).status;
  assert.equal(status, 429);
  assert.equal((await s.login(PASSWORD, { "x-forwarded-for": "192.0.2.1" })).status, 429);
});

test("every response carries the security headers", async () => {
  const s = await boot();
  for (const path of ["/", "/app.js", "/api/state", "/healthz", "/nope"]) {
    const res = await fetch(s.url + path);
    await res.arrayBuffer();
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self';/, path);
    assert.match(csp, /frame-ancestors 'none'/, path);
    assert.doesNotMatch(csp, /unsafe-eval|script-src[^;]*unsafe-inline/, path);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
    assert.equal(res.headers.get("referrer-policy"), "no-referrer", path);
    assert.equal(res.headers.get("x-frame-options"), "DENY", path);
    assert.match(res.headers.get("strict-transport-security") ?? "", /max-age=\d+/, path);
  }
});

test("the pages have no inline script for the policy to block", async () => {
  const s = await boot();
  for (const page of ["/", "/handoff.html"]) {
    const html = await (await fetch(s.url + page)).text();
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, page);
    assert.doesNotMatch(html, /\son[a-z]+=/, page);
  }
});

test("malformed JSON is the client's error, state changes need the app's header", async () => {
  const s = await boot();
  const bad = await fetch(`${s.url}/api/login`, { method: "POST", body: "{" });
  assert.equal(bad.status, 400);
  const cookie = cookieOf(await s.login(PASSWORD));
  const csrf = await fetch(`${s.url}/api/tokens`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "x" }) });
  assert.equal(csrf.status, 403);
});

test("an approved key that nobody collects is withdrawn", async () => {
  const s = await boot();
  const now = Date.now();
  s.db.run("INSERT INTO vms (name, size, controller, created_by, created_at, last_active_at) VALUES ('shared', 'small', 'agent', 'someone', ?, ?)", now, now);
  const who = { sessionId: "s1", label: "claude · test" };
  const collected = await s.core.requestAccess(who, "shared", "in time");
  await s.core.decideApproval(collected.approvalId!, true);
  await s.core.sweep();
  assert.match((await s.core.waitApproval(who, collected.approvalId!, 0)).key ?? "", /^tdd_/);
  assert.equal(s.core.hasSessionAccess(who, "shared"), true);

  const late = await s.core.requestAccess({ sessionId: "s2", label: "claude · late" }, "shared", "too late");
  await s.core.decideApproval(late.approvalId!, true);
  s.db.run("UPDATE approvals SET decided_at = ? WHERE id = ?", now - 31 * 60_000, late.approvalId!);
  await s.core.sweep();
  assert.equal((await s.core.waitApproval({ sessionId: "s2", label: "claude · late" }, late.approvalId!, 0)).key, undefined);
  assert.equal(s.db.get<{ n: number }>("SELECT count(*) AS n FROM keys WHERE vm = 'shared' AND revoked_at IS NULL")!.n, 1);
  assert.equal(s.db.get<{ n: number }>("SELECT count(*) AS n FROM approvals WHERE issued_key IS NOT NULL")!.n, 0);
});

test("a file link works only for the desktop it was made for, not a new one of the same name", async () => {
  const s = await boot();
  s.db.run("INSERT INTO vms (name, size, controller, created_by, created_at, last_active_at) VALUES ('pc', 'small', 'agent', 'x', 2000, 2000)");
  const key = s.config.secrets.signingKey;
  const link = (payload: object) => fetch(`${s.url}/files/${sign(key, "file", { vm: "pc", path: "/home/tandesk/a.txt", mode: "download", as: "agent", ...payload }, 900)}`);
  assert.equal((await link({ c: 1000 })).status, 410, "made for an earlier desktop named pc");
  assert.equal((await link({})).status, 410, "says nothing about which desktop");
  assert.equal((await link({ vm: "gone", c: 2000 })).status, 410);
});

test("push subscriptions must point at an https push service", async () => {
  const s = await boot();
  const cookie = cookieOf(await s.login(PASSWORD));
  const subscribe = (endpoint: unknown) =>
    fetch(`${s.url}/api/push/subscribe`, { method: "POST", headers: { cookie, "x-tandesk": "1", "content-type": "application/json" }, body: JSON.stringify({ endpoint, keys: { p256dh: "x", auth: "y" } }) });
  for (const bad of ["http://docker-proxy:2375/containers/json", "file:///etc/passwd", "not a url", 42]) {
    assert.equal((await subscribe(bad)).status, 400, String(bad));
  }
  assert.equal((await subscribe("https://fcm.googleapis.com/fcm/send/abc")).status, 200);
});

test("a download of a file that can't be read is a 404, not an empty file", async () => {
  const s = await boot(undefined, undefined, {
    state: async () => "running",
    exec: async () => ({ exitCode: 0, stdout: Buffer.from("TANDESK-FIREWALL ok"), stderr: Buffer.alloc(0) }),
    fileStream: async (_vm: string, path: string) => {
      const out = new PassThrough();
      setTimeout(() => (path.endsWith("/ok.txt") ? out.end("hello") : out.destroy(new Error(`cannot read ${path}: not a file, or no access`))), 10);
      return out;
    },
  });
  s.db.run("INSERT INTO vms (name, size, controller, created_by, created_at, last_active_at) VALUES ('pc', 'small', 'agent', 'x', 2000, 2000)");
  const key = s.config.secrets.signingKey;
  const get = (path: string) => fetch(`${s.url}/files/${sign(key, "file", { vm: "pc", c: 2000, path, mode: "download", as: "agent" }, 900)}`);
  assert.equal((await get("/home/tandesk/missing.txt")).status, 404);
  const ok = await get("/home/tandesk/ok.txt");
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "hello");
});
