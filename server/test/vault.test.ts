// The sign-in vault: the browser's sealing (ui/vault-crypto.js, run here in Node's WebCrypto),
// device approval, the sign-in steps against a fake site, and the HTTP flow end to end with the
// password checked to be nowhere it could stay.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { createCore } from "../src/core.ts";
import { openDb } from "../src/db.ts";
import { createHttp } from "../src/http.ts";
import { createPush } from "../src/push.ts";
import { createTokens } from "../src/tokens.ts";
import { createSignIn, runSteps, PASSWORD_FIELD, USERNAME_FIELD, type LoginTab } from "../src/signin.ts";
import { createVault, mayTypeOn, PLATFORMS, platformOf } from "../src/vault.ts";
// @ts-ignore: plain browser module, no types
import * as vc from "../../ui/vault-crypto.js";

const PASSWORD = "owner password";
const SECRET = "Test-Only-Pa55word!";
const closers: (() => void)[] = [];
after(() => closers.forEach((close) => close()));

/** A sign-in page that behaves like Google's: identifier, then password, then away to the account. */
function fakeSite(start = "https://accounts.google.com/v3/signin/identifier") {
  const typed: { selector: string; text: string; url: string }[] = [];
  let url = start;
  let stage: "user" | "pass" | "code" | "done" = "user";
  let needsCode = false;
  const tab: LoginTab = {
    url: () => url,
    visible: async (sel) => (sel === USERNAME_FIELD && stage === "user") || (sel === PASSWORD_FIELD && stage === "pass"),
    type: async (selector, text, guard) => {
      if (!guard(url)) throw new Error("guard");
      typed.push({ selector, text, url });
    },
    submit: async () => {
      if (stage === "user") stage = "pass";
      else if (stage === "pass") (stage = needsCode ? "code" : "done"), (url = needsCode ? "https://accounts.google.com/v3/signin/challenge/totp" : "https://myaccount.google.com/");
    },
    pickAccount: async () => false,
    hasCookie: async () => stage === "done",
  };
  return {
    tab, typed,
    go: (u: string) => void (url = u),
    code: () => void (needsCode = true),
    finishCode: () => void ((stage = "done"), (url = "https://myaccount.google.com/")),
  };
}
const fastClock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
};

test("a sealed password opens only on its device and for its own entry", async () => {
  const a = await vc.makeDeviceKeys();
  const b = await vc.makeDeviceKeys();
  const entry = { id: "ent_abcdefgh12", platform: "google", url: null };
  const box = await vc.seal(entry, { id: "dev_a", enc_key: a.encKey }, { username: "test@example.com", password: SECRET });
  assert.ok(!JSON.stringify(box).includes(SECRET));
  assert.deepEqual(await vc.open(entry, "dev_a", a.ecdh.privateKey, box), { username: "test@example.com", password: SECRET });
  // Another device's key, another entry, a changed sign-in address: none of them opens it.
  await assert.rejects(vc.open(entry, "dev_a", b.ecdh.privateKey, box));
  await assert.rejects(vc.open({ ...entry, id: "ent_other12345" }, "dev_a", a.ecdh.privateKey, box));
  await assert.rejects(vc.open({ ...entry, platform: "other", url: "https://evil.example/" }, "dev_a", a.ecdh.privateKey, box));
  await assert.rejects(vc.open(entry, "dev_b", a.ecdh.privateKey, box));
  // The private keys can be used but not exported.
  await assert.rejects(globalThis.crypto.subtle.exportKey("jwk", a.ecdh.privateKey));
});

test("only an approved device can let a new one in", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "tandesk-vault-")));
  closers.push(() => db.raw.close());
  const vault = createVault(db);
  const ka = await vc.makeDeviceKeys();
  const kb = await vc.makeDeviceKeys();
  const kc = await vc.makeDeviceKeys();
  const a = vault.addDevice("phone", ka.encKey, ka.signKey);
  assert.equal(a.status, "approved", "the first device is trusted");
  const pub = (d: { id: string; enc_key: unknown; sign_key: unknown }) => d;

  const entry = { id: "ent_google0001", platform: "google", url: null };
  vault.saveEntry({ ...entry, label: "Google", sealed: { [a.id]: await vc.seal(entry, pub(a), { username: "u", password: SECRET }) } });
  const b = vault.addDevice("mac", kb.encKey, kb.signKey);
  assert.equal(b.status, "pending");
  assert.throws(() => vault.sealedFor(entry.id, b.id), /no copy/);
  // Saving must cover exactly the approved devices: a pending one gets nothing.
  await assert.rejects(async () => vault.saveEntry({ ...entry, sealed: { [a.id]: await vc.seal(entry, pub(a), { password: SECRET }), [b.id]: await vc.seal(entry, pub(b), { password: SECRET }) } }), /every approved device/);

  const sealedForB = { [entry.id]: await vc.seal(entry, pub(b), await vc.open(entry, a.id, ka.ecdh.privateKey, vault.sealedFor(entry.id, a.id))) };
  // Signed by the wrong key, or by a device that is itself still pending: refused.
  const c = vault.addDevice("stranger", kc.encKey, kc.signKey);
  const byC = await vc.signApproval(kc.ecdsa.privateKey, pub(b));
  const byAforB = await vc.signApproval(ka.ecdsa.privateKey, pub(b));
  assert.throws(() => vault.approveDevice(b.id, a.id, "AAAA", sealedForB), /signature/);
  assert.throws(() => vault.approveDevice(b.id, a.id, byC, sealedForB), /signature/);
  assert.throws(() => vault.approveDevice(b.id, c.id, byC, sealedForB), /already has vault access/);
  // A signature for another device's keys doesn't carry over.
  assert.throws(() => vault.approveDevice(c.id, a.id, byAforB, { [entry.id]: sealedForB[entry.id] }), /signature/);
  vault.approveDevice(b.id, a.id, await vc.signApproval(ka.ecdsa.privateKey, pub(b)), sealedForB);
  assert.equal(vault.device(b.id)!.status, "approved");
  assert.equal((await vc.open(entry, b.id, kb.ecdh.privateKey, vault.sealedFor(entry.id, b.id))).password, SECRET);

  vault.removeDevice(b.id);
  assert.throws(() => vault.sealedFor(entry.id, b.id), /no copy/);
});

test("passwords are typed only on the platform's own https hosts", () => {
  const g = PLATFORMS.google;
  assert.ok(mayTypeOn(g, "https://accounts.google.com/v3/signin/identifier"));
  for (const u of ["http://accounts.google.com/", "https://accounts.google.com.evil.example/", "https://evil.example/?accounts.google.com", "https://myaccount.google.com/", "javascript:alert(1)", "about:blank"]) assert.ok(!mayTypeOn(g, u), u);
  const other = platformOf({ platform: "other", url: "https://practice.example/login" });
  assert.ok(mayTypeOn(other, "https://practice.example/login?next=/"));
  assert.ok(!mayTypeOn(other, "https://www.practice.example/login"));
});

test("sign-in types the username and password once each, then sees success", async () => {
  const site = fakeSite();
  const steps: string[] = [];
  const out = await runSteps(PLATFORMS.google, { username: "test@example.com", password: SECRET }, site.tab, () => true, (s) => steps.push(s), fastClock());
  assert.equal(out.status, "signed_in");
  assert.deepEqual(site.typed.map((t) => [t.selector, t.text]), [[USERNAME_FIELD, "test@example.com"], [PASSWORD_FIELD, SECRET]]);
  assert.ok(!steps.join(" ").includes(SECRET));
});

test("on a one-page form the username goes in before the password, sent once", async () => {
  const typed: string[] = [];
  let submits = 0;
  let url = "https://practice.example/login";
  const tab: LoginTab = {
    url: () => url,
    visible: async (sel) => url.endsWith("/login") && (sel === USERNAME_FIELD || sel === PASSWORD_FIELD),
    type: async (sel, text) => void typed.push(sel === USERNAME_FIELD ? `user:${text}` : "password"),
    submit: async () => void (submits++, (url = "https://practice.example/secure")),
    pickAccount: async () => false,
    hasCookie: async () => false,
  };
  const out = await runSteps(platformOf({ platform: "other", url: "https://practice.example/login" }), { username: "practice", password: SECRET }, tab, () => true, () => {}, fastClock());
  assert.equal(out.status, "signed_in");
  assert.deepEqual(typed, ["user:practice", "password"]);
  assert.equal(submits, 1);
});

test("2FA is left to the owner: nothing more is typed while it waits", async () => {
  const site = fakeSite();
  site.code();
  const clock = fastClock();
  let ticks = 0;
  const out = await runSteps(PLATFORMS.google, { username: "u@example.com", password: SECRET }, site.tab, () => (++ticks === 20 && site.finishCode(), true), () => {}, clock);
  assert.equal(out.status, "signed_in");
  assert.equal(site.typed.length, 2);
});

test("a page on the wrong host gets nothing, and the password is dropped in time", async () => {
  const site = fakeSite("https://accounts.google.com.evil.example/signin");
  const out = await runSteps(PLATFORMS.google, { username: "u", password: SECRET }, site.tab, () => true, () => {}, fastClock());
  assert.equal(out.status, "failed");
  assert.equal(site.typed.length, 0);
});

test("a handoff that ends stops the sign-in", async () => {
  const site = fakeSite();
  let live = true;
  const out = await runSteps(PLATFORMS.google, { username: "u", password: SECRET }, { ...site.tab, visible: async () => ((live = false), false) }, () => live, () => {}, fastClock());
  assert.equal(out.status, "cancelled");
});

test("a browser error never carries the page's text out", async () => {
  const site = fakeSite();
  const tab = { ...site.tab, type: async () => { throw new Error(`typed ${SECRET} into the wrong place`); } };
  const out = await runSteps(PLATFORMS.google, { username: "u", password: SECRET }, tab, () => true, () => {}, fastClock());
  assert.equal(out.status, "failed");
  assert.ok(!out.step.includes(SECRET));
});

test("over HTTP: sign in from a handoff, the handoff ends, and the password is stored nowhere", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "tandesk-signin-"));
  const config = loadConfig({ DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, PUBLIC_URL: "https://tandesk.test" });
  const db = openDb(config.dataDir);
  const docker = { image: { state: "ready" }, states: async () => new Map(), hostResources: async () => ({ cpus: 4, memoryBytes: 8 * 1024 ** 3 }) } as any;
  const push = createPush(config, db);
  const core = createCore(config, db, docker, push);
  const vault = createVault(db);
  const site = fakeSite();
  const browser = { page: async () => ({ url: () => "https://www.youtube.com/" }), newTab: async () => ({ goto: async () => {} }), clearPasswords: async () => {} } as any;
  const signin = createSignIn(db, core, browser, vault, () => site.tab);
  const server = createHttp({ config, core, docker, desktop: {} as any, browser, push, tokens: createTokens(config, db), vault, signin });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  closers.push(() => (server.close(), server.closeAllConnections(), db.raw.close()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const call = async (path: string, body?: unknown, who = cookie) => {
    const res = await fetch(base + path, { method: body ? "POST" : "GET", headers: { cookie: who, "x-tandesk": "1", "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };

  const k = await vc.makeDeviceKeys();
  const dev = (await call("/api/vault/devices", { name: "phone", enc_key: k.encKey, sign_key: k.signKey })).body;
  const entry = { id: "ent_google0002", platform: "google", url: null };
  const box = await vc.seal(entry, dev, { username: "test@example.com", password: SECRET });
  assert.equal((await call("/api/vault/entries", { ...entry, label: "Google", sealed: { [dev.id]: box } })).status, 200);
  assert.equal((await call("/api/vault", undefined, "")).status, 401);

  db.run("INSERT INTO vms (name, size, controller, created_by, created_at, last_active_at) VALUES ('desk1', 'small', 'agent', 'test', 0, 0)");
  const h = await core.requestHuman({ sessionId: "s", label: "claude" }, "desk1", "Sign in to Google");
  // Not yet opened by the owner: no typing.
  assert.equal((await call(`/api/handoffs/${h.id}/signin`, { entry: entry.id, username: "x", password: SECRET })).status, 400);
  core.activateHandoff(h.id);
  const offer = (await call(`/api/handoffs/${h.id}/signin`)).body;
  assert.deepEqual(offer.entries.map((e: any) => e.id), [entry.id]);

  // The device opens its box and sends the plaintext once.
  const sealed = (await call(`/api/vault/sealed/${entry.id}?device=${dev.id}`)).body;
  const secret = await vc.open(entry, dev.id, k.ecdh.privateKey, sealed);
  const started = await call(`/api/handoffs/${h.id}/signin`, { entry: entry.id, ...secret });
  assert.equal(started.status, 200);
  assert.throws(() => core.assertAgentControl(core.getVm("desk1")!), /paused/);
  let a = started.body;
  for (let i = 0; i < 100 && a.status === "running"; i++) {
    await new Promise((r) => setTimeout(r, 50));
    a = (await call(`/api/signins/${a.id}`)).body;
  }
  assert.equal(a.status, "signed_in");
  assert.equal(core.getHandoff(h.id)!.status, "done");
  assert.match(core.getHandoff(h.id)!.note!, /Signed in to Google/);
  assert.equal(core.getVm("desk1")!.controller, "agent");
  assert.equal(site.typed.find((t) => t.selector === PASSWORD_FIELD)?.text, SECRET);

  // Nowhere to be found: history, activity log, the database files.
  assert.ok(!JSON.stringify((await call("/api/vault")).body).includes(SECRET));
  assert.ok(!JSON.stringify(core.events("desk1")).includes(SECRET));
  db.raw.exec("PRAGMA wal_checkpoint(FULL)");
  for (const f of ["tandesk.db", "tandesk.db-wal"].map((f) => join(dataDir, f)).filter(existsSync)) assert.ok(!readFileSync(f).includes(SECRET), f);
});
