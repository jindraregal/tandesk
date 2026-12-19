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
import { createAccounts } from "../src/accounts.ts";
import { createVault, mayTypeOn, PLATFORMS, platformOf, siteOf, startsOn, onLoginPage } from "../src/vault.ts";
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

test("passwords are typed only on the platform's own https hosts, or any other site's own domain", () => {
  const g = PLATFORMS.google;
  assert.ok(mayTypeOn(g, "https://accounts.google.com/v3/signin/identifier"));
  for (const u of ["http://accounts.google.com/", "https://accounts.google.com.evil.example/", "https://evil.example/?accounts.google.com", "https://myaccount.google.com/", "javascript:alert(1)", "about:blank"]) assert.ok(!mayTypeOn(g, u), u);
  const other = platformOf({ platform: "other", url: "https://practice.example/login" });
  assert.ok(mayTypeOn(other, "https://practice.example/login?next=/"));
  // Another site's sign-in may move between the hosts of its registrable domain, never off it.
  assert.ok(mayTypeOn(other, "https://www.practice.example/login"));
  for (const u of ["http://www.practice.example/login", "https://practice.example.evil.test/", "https://evilpractice.example/", "https://evil.test/?practice.example", "about:blank"]) assert.ok(!mayTypeOn(other, u), u);
  assert.ok(startsOn(other, "https://practice.example/x") && !startsOn(other, "https://www.practice.example/login"));
  assert.equal(siteOf("login.bank.co.uk"), "bank.co.uk");
  // A private suffix keeps each customer's site apart, and an IP is a site of its own.
  assert.ok(!mayTypeOn(platformOf({ platform: "other", url: "https://alice.github.io/login" }), "https://bob.github.io/login"));
  assert.ok(!mayTypeOn(platformOf({ platform: "other", url: "https://10.0.0.1/login" }), "https://10.0.0.2/login"));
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

/**
 * The app over HTTP, signed in as the owner, with an approved device, a desktop "desk1" that Claude
 * drives, and a fake browser there that shows `page.shown` and signs in on `site`.
 */
async function vaultServer(site: ReturnType<typeof fakeSite>) {
  const dataDir = mkdtempSync(join(tmpdir(), "tandesk-signin-"));
  const config = loadConfig({ DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, PUBLIC_URL: "https://tandesk.test" });
  const db = openDb(config.dataDir);
  const docker = { image: { state: "ready" }, states: async () => new Map(), hostResources: async () => ({ cpus: 4, memoryBytes: 8 * 1024 ** 3 }) } as any;
  const push = createPush(config, db);
  const core = createCore(config, db, docker, push);
  const vault = createVault(db);
  const page = { shown: "https://www.youtube.com/" };
  const browser = { page: async () => ({ url: () => page.shown }), visiblePage: async () => ({ url: () => page.shown, reload: async () => {}, waitForLoadState: async () => {} }), peekUrl: async () => page.shown, newTab: async () => ({ goto: async () => {}, waitForLoadState: async () => {} }), clearPasswords: async () => {}, disconnect: async () => {} } as any;
  const accounts = createAccounts(db, config.secrets.signingKey);
  const signin = createSignIn(db, core, browser, vault, () => site.tab, { accounts });
  const server = createHttp({ config, core, docker, desktop: {} as any, browser, push, tokens: createTokens(config, db), vault, signin, accounts });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  closers.push(() => (server.close(), server.closeAllConnections(), db.raw.close()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const call = async (path: string, body?: unknown, who = cookie) => {
    const res = await fetch(base + path, { method: body ? "POST" : "GET", headers: { cookie: who, "x-tandesk": "1", "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  /** Follows an attempt until it ends, as the app does. */
  const finish = async (a: any) => {
    for (let i = 0; i < 100 && a.status === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      a = (await call(`/api/signins/${a.id}`)).body;
    }
    return a;
  };
  const k = await vc.makeDeviceKeys();
  const dev = (await call("/api/vault/devices", { name: "phone", enc_key: k.encKey, sign_key: k.signKey })).body;
  db.run("INSERT INTO vms (name, size, controller, created_by, created_at, last_active_at) VALUES ('desk1', 'small', 'agent', 'test', 0, 0)");
  return { dataDir, db, core, page, base, cookie, call, finish, k, dev, accounts };
}

test("over HTTP: sign in from a handoff, the handoff ends, and the password is stored nowhere", async () => {
  const site = fakeSite();
  const { dataDir, db, core, page, base, cookie, call, finish, k, dev, accounts } = await vaultServer(site);
  const entry = { id: "ent_google0002", platform: "google", url: null };
  const box = await vc.seal(entry, dev, { username: "test@example.com", password: SECRET });
  assert.equal((await call("/api/vault/entries", { ...entry, label: "Google", sealed: { [dev.id]: box } })).status, 200);
  assert.equal((await call("/api/vault", undefined, "")).status, 401);

  const h = await core.requestHuman({ sessionId: "s", label: "claude" }, "desk1", "Sign in to Google");
  // Not yet opened by the owner: no typing.
  assert.equal((await call(`/api/handoffs/${h.id}/signin`, { entry: entry.id, username: "x", password: SECRET })).status, 400);
  core.activateHandoff(h.id);
  const offer = (await call(`/api/handoffs/${h.id}/signin`)).body;
  // Another site is open: nothing for it, but the owner learns there's one more sign-in.
  assert.deepEqual([offer.host, offer.entries, offer.others, offer.any], ["www.youtube.com", [], 1, true]);
  // The entry is offered for any page of its site the owner has open.
  page.shown = "https://mail.google.com/mail/u/0/";
  assert.equal((await call(`/api/handoffs/${h.id}/signin`)).body.entries[0].match, true);

  // The device opens its box and sends the plaintext once.
  const sealed = (await call(`/api/vault/sealed/${entry.id}?device=${dev.id}`)).body;
  const secret = await vc.open(entry, dev.id, k.ecdh.privateKey, sealed);
  const started = await call(`/api/handoffs/${h.id}/signin`, { entry: entry.id, ...secret });
  assert.equal(started.status, 200);
  assert.throws(() => core.assertAgentControl(core.getVm("desk1")!), /paused/);
  const a = await finish(started.body);
  assert.equal(a.status, "signed_in");
  assert.equal(core.getHandoff(h.id)!.status, "done");
  // The handoff is over: nothing more is offered, and the app stops asking.
  const after = (await call(`/api/handoffs/${h.id}/signin`)).body;
  assert.deepEqual([after.ended, after.entries, after.attempts.map((x: any) => x.status)], [true, [], ["signed_in"]]);
  assert.match(core.getHandoff(h.id)!.note!, /Signed in to Google/);
  assert.equal(core.getVm("desk1")!.controller, "agent");
  assert.equal(site.typed.find((t) => t.selector === PASSWORD_FIELD)?.text, SECRET);
  // The account counts as used for Google, under its HMAC: offered first next time.
  assert.deepEqual(db.all("SELECT service, account, uses FROM account_uses").map((r) => ({ ...(r as object) })), [{ service: "google.com", account: accounts.accountId("Test@Example.com "), uses: 1 }]);
  assert.deepEqual([...accounts.entryUses(["google.com"]).keys()], [entry.id]);

  // Nowhere to be found: history, activity log, the database files.
  const vaultView = (await call("/api/vault")).body;
  assert.ok(!JSON.stringify(vaultView).includes(SECRET));
  assert.deepEqual(vaultView.recipes, []);
  // Forgetting learned steps takes any domain, percent-encoded; one never learned is not found.
  const forget = (domain: string) => fetch(`${base}/api/vault/recipes/${domain}`, { method: "DELETE", headers: { cookie, "x-tandesk": "1" } }).then((r) => r.status);
  assert.deepEqual([await forget("example.com"), await forget("b%C3%BCcher.example"), await forget("%E0%A4%A")], [404, 404, 400]);
  assert.ok(!JSON.stringify(core.events("desk1")).includes(SECRET));
  db.raw.exec("PRAGMA wal_checkpoint(FULL)");
  for (const f of ["tandesk.db", "tandesk.db-wal"].map((f) => join(dataDir, f)).filter(existsSync)) {
    assert.ok(!readFileSync(f).includes(SECRET), f);
    assert.ok(!readFileSync(f).includes("test@example.com"), `${f}: the username`);
  }
});

test("only the saved sign-in page itself is reused: https, the same host and path", () => {
  const bank = platformOf({ platform: "other", url: "https://identita.banka.example/prihlaseni" });
  for (const url of ["https://identita.banka.example/prihlaseni", "https://identita.banka.example/prihlaseni/?lang=cs#ib"]) assert.equal(onLoginPage(bank, url), true, url);
  for (const url of ["https://identita.banka.example/ib/prevod", "https://www.identita.banka.example/prihlaseni", "http://identita.banka.example/prihlaseni", "about:blank", "nonsense"])
    assert.equal(onLoginPage(bank, url), false, url);
});

test("a saved page for setting a password, registering or confirming is no place to start: the host's front page is", () => {
  const start = (url: string) => platformOf({ platform: "other", url }).loginUrl;
  for (const path of ["/password/change/5f0c2a8e-1d7b-4c1e-9a65-0b6f3a2d9c41", "/account/changePassword", "/zapomenute-heslo", "/zmena-hesla", "/reset/abc123", "/forgot", "/registrace", "/sign-up", "/verify-email/xyz", "/Passwort-%C3%A4ndern", "/invitation/accept", "/login/register", "/users/password/new"])
    assert.equal(start(`https://app.firma.example${path}`), "https://app.firma.example/", path);
  for (const url of ["https://app.firma.example/login", "https://identita.banka.example/prihlaseni/", "https://www.shop.example/auth/pages/web/", "https://id.example/u/login/password", "https://shop.example/password", "https://practice.example/", "https://shop.example/prihlaseni-a-registrace", "https://shop.example/registrace/prihlaseni"])
    assert.equal(start(url), url, url);
  // The front page is the one reused then; the saved page keeps its site and is never opened.
  const p = platformOf({ platform: "other", url: "https://app.firma.example/password/change/5f0c2a8e" });
  assert.ok(onLoginPage(p, "https://app.firma.example/") && !onLoginPage(p, "https://app.firma.example/password/change/5f0c2a8e"));
  assert.deepEqual([p.hosts, p.site], [["app.firma.example"], "firma.example"]);
});

test("a learned sign-in reuses the owner's tab only on its saved page, and a hung browser is cut off", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "tandesk-signin-"));
  const config = loadConfig({ DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, PUBLIC_URL: "https://tandesk.test" });
  const db = openDb(config.dataDir);
  closers.push(() => db.raw.close());
  const docker = { image: { state: "ready" }, states: async () => new Map(), hostResources: async () => ({ cpus: 4, memoryBytes: 8 * 1024 ** 3 }) } as any;
  const core = createCore(config, db, docker, createPush(config, db));
  const vault = createVault(db);
  let shown = "";
  const did: string[] = [];
  const load = async () => void did.push("load");
  const browser = {
    visiblePage: async () => ({ url: () => shown, reload: async () => void did.push("reload"), waitForLoadState: load }),
    newTab: async () => (did.push("new tab"), { goto: async (url: string) => void did.push(`goto ${url}`), waitForLoadState: load }),
    clearPasswords: async () => {},
    disconnect: async () => void did.push("disconnect"),
  } as any;
  // Every call on the page hangs, as on a frozen tab.
  const hang = () => new Promise<never>(() => {});
  const tab = { url: () => "https://bank.example/prihlaseni", closed: () => false, summary: hang, state: hang, info: hang, fill: hang, click: hang, enter: hang };
  const signin = createSignIn(db, core, browser, vault, undefined, { makeLearnTab: () => tab, limitMs: 100 });
  db.run("INSERT INTO vault_entries (id, platform, label, url, enabled, created_at, updated_at) VALUES ('ent_bank00001', 'other', 'Bank', 'https://bank.example/prihlaseni', 1, 0, 0)");
  db.run("INSERT INTO vms (name, size, controller, created_by, created_at, last_active_at) VALUES ('desk1', 'small', 'agent', 'test', 0, 0)");
  const h = await core.requestHuman({ sessionId: "s", label: "claude" }, "desk1", "Sign in to the bank");
  core.activateHandoff(h.id);
  const attempt = async (url: string) => {
    shown = url;
    did.length = 0;
    let a = signin.start({ handoff: h.id }, "ent_bank00001", "alice.novak", SECRET);
    for (let i = 0; i < 100 && a.status === "running"; i++) {
      await new Promise((r) => setTimeout(r, 20));
      a = signin.get(a.id)!;
    }
    return a;
  };

  // Another page of the bank, a payment form say, is left alone: the sign-in page opens in a new tab.
  const a = await attempt("https://bank.example/ib/platba");
  assert.deepEqual([a.status, a.step], ["failed", "The sign-in took too long, so Tandesk stopped it. Finish in the live view."]);
  assert.deepEqual(did, ["new tab", "goto https://bank.example/prihlaseni", "load", "disconnect"]);
  assert.equal(signin.running("desk1"), false);
  assert.equal(core.getHandoff(h.id)!.status, "active");
  // The saved page itself, with a query of its own, is reloaded and used.
  await attempt("https://bank.example/prihlaseni/?lang=cs");
  assert.deepEqual(did, ["reload", "load", "disconnect"]);
});

test("the owner, or whoever holds the handoff, stops a running sign-in: nothing more is typed and the desktop is free", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "tandesk-signin-"));
  const config = loadConfig({ DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, PUBLIC_URL: "https://tandesk.test" });
  const db = openDb(config.dataDir);
  const docker = { image: { state: "ready" }, states: async () => new Map(), hostResources: async () => ({ cpus: 4, memoryBytes: 8 * 1024 ** 3 }) } as any;
  const push = createPush(config, db);
  const core = createCore(config, db, docker, push);
  const vault = createVault(db);
  const did: string[] = [];
  const browser = {
    visiblePage: async () => ({ url: () => "", reload: async () => {}, waitForLoadState: async () => {} }),
    newTab: async () => ({ goto: async () => {}, waitForLoadState: async () => {} }),
    peekUrl: async () => "https://bank.example/prihlaseni",
    clearPasswords: async () => void did.push("clear passwords"),
    disconnect: async () => void did.push("disconnect"),
  } as any;
  // The page never answers, as while a site waits for 2FA: only a stop ends the attempt early.
  const hang = () => new Promise<never>(() => {});
  const tab = { url: () => "https://bank.example/prihlaseni", closed: () => false, summary: hang, state: hang, info: hang, fill: hang, click: hang, enter: hang };
  const signin = createSignIn(db, core, browser, vault, undefined, { makeLearnTab: () => tab });
  const server = createHttp({ config, core, docker, desktop: {} as any, browser, push, tokens: createTokens(config, db), vault, signin });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  closers.push(() => (server.close(), server.closeAllConnections(), db.raw.close()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
  const owner = login.headers.get("set-cookie")!.split(";")[0];
  const stop = async (id: string, who: string) => {
    const res = await fetch(`${base}/api/signins/${id}/cancel`, { method: "POST", headers: { cookie: who, "x-tandesk": "1" } });
    return { status: res.status, body: await res.json() };
  };
  db.run("INSERT INTO vault_entries (id, platform, label, url, enabled, created_at, updated_at) VALUES ('ent_bank00001', 'other', 'Bank', 'https://bank.example/prihlaseni', 1, 0, 0)");
  db.run("INSERT INTO vms (name, size, controller, created_by, created_at, last_active_at) VALUES ('desk1', 'small', 'agent', 'test', 0, 0)");
  const h = await core.requestHuman({ sessionId: "s", label: "claude" }, "desk1", "Sign in to the bank");
  const redeemed = await fetch(base + new URL(h.link).pathname, { redirect: "manual" });
  const holder = redeemed.headers.get("set-cookie")!.split(";")[0];

  const a = signin.start({ handoff: h.id }, "ent_bank00001", "alice.novak", SECRET);
  assert.equal(signin.running("desk1"), true);
  assert.equal((await stop(a.id, "")).status, 401);
  const out = await stop(a.id, holder);
  assert.equal(out.status, 200);
  assert.deepEqual([out.body.status, out.body.step], ["cancelled", "You stopped the sign-in. Finish in the live view, or try again."]);
  assert.deepEqual(did, ["disconnect", "clear passwords"]);
  assert.equal(signin.running("desk1"), false);
  assert.equal(core.getHandoff(h.id)!.status, "active");
  assert.match((await stop(a.id, owner)).body.error, /already over/);
  assert.ok(!JSON.stringify(core.events("desk1", 20)).includes(SECRET));

  // A sign-in in the owner's own takeover is only the owner's to stop.
  core.finishHandoff(h.id, "done", "you");
  core.setController("desk1", "human", "you");
  const b = signin.start({ vm: "desk1" }, "ent_bank00001", "alice.novak", SECRET);
  assert.equal((await stop(b.id, holder)).status, 401);
  assert.equal((await stop(b.id, owner)).body.status, "cancelled");
  assert.equal(signin.running("desk1"), false);
});

test("the open tab offers the sign-ins of its site: www, other subdomains and any path, never a look-alike", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "tandesk-vault-")));
  closers.push(() => db.raw.close());
  const add = (id: string, url: string) => db.run("INSERT INTO vault_entries (id, platform, label, url, enabled, created_at, updated_at) VALUES (?, 'other', ?, ?, 1, 0, 0)", id, new URL(url).hostname, url);
  add("ent_hornbachw", "https://www.hornbach.cz/auth/pages/web/");
  add("ent_hornbachb", "https://hornbach.cz/prihlaseni");
  add("ent_hornbachc", "https://login.hornbach.com/auth/realms/hornbach/protocol/openid-connect/auth");
  add("ent_bankcouk1", "https://login.example.co.uk/signin");
  add("ent_alicegh01", "https://alice.github.io/login");
  let shown = "";
  const signin = createSignIn(db, {} as any, { peekUrl: async () => shown } as any, createVault(db));
  /** The entries offered for a tab, in order; those for its very host marked "!". */
  const offered = async (url: string) => {
    shown = url;
    return (await signin.suggest("desk1")).entries.filter((e) => e.match).map((e) => e.id + (e.exact ? "!" : ""));
  };
  // Hornbach's sign-in as it opens: on www, deep under /auth, with a query.
  const login = "https://www.hornbach.cz/auth/pages/web/?context=DEFAULT&redirectUri=https%3A%2F%2Fwww.hornbach.cz%2Fcustomer%2Faccount";
  assert.deepEqual(await offered(login), ["ent_hornbachw!", "ent_hornbachb"]);
  assert.deepEqual(await offered("https://WWW.Hornbach.CZ/kosik"), ["ent_hornbachw!", "ent_hornbachb"]);
  assert.deepEqual(await offered("https://hornbach.cz/"), ["ent_hornbachb!", "ent_hornbachw"]);
  assert.deepEqual((await offered("https://muj.hornbach.cz/ucet")).sort(), ["ent_hornbachb", "ent_hornbachw"]);
  // Another domain of the same company is another site: listed with the others, not offered here.
  assert.deepEqual(await offered("https://login.hornbach.com/auth/realms/hornbach/protocol/openid-connect/auth?client_id=web"), ["ent_hornbachc!"]);
  for (const url of ["https://hornbach.cz.evil.example/auth/pages/web/", "https://evilhornbach.cz/", "https://www.hornbach.de/", "about:blank", "chrome://newtab/", ""]) assert.deepEqual(await offered(url), [], url);
  // A site under a public suffix is its own, and so is each customer of a private one.
  assert.deepEqual(await offered("https://www.example.co.uk/"), ["ent_bankcouk1"]);
  assert.deepEqual(await offered("https://other.co.uk/login"), []);
  assert.deepEqual(await offered("https://alice.github.io/login?next=/"), ["ent_alicegh01!"]);
  assert.deepEqual(await offered("https://bob.github.io/login"), []);
  // The password goes only where it belongs: the open sign-in page is reused, the whole .cz site
  // may be typed on, the .com one may not.
  const hornbach = platformOf({ platform: "other", url: "https://www.hornbach.cz/auth/pages/web/" });
  assert.ok(onLoginPage(hornbach, login));
  assert.ok(mayTypeOn(hornbach, login) && mayTypeOn(hornbach, "https://hornbach.cz/prihlaseni"));
  assert.ok(!mayTypeOn(hornbach, "https://login.hornbach.com/auth/realms/hornbach/protocol/openid-connect/auth"));
});

test("over HTTP: after taking a desktop over in the app, the owner signs in from the vault and keeps driving", async () => {
  const site = fakeSite();
  const { db, core, page, base, call, finish, k, dev } = await vaultServer(site);
  const entry = { id: "ent_google0003", platform: "google", url: null };
  const box = await vc.seal(entry, dev, { username: "test@example.com", password: SECRET });
  assert.equal((await call("/api/vault/entries", { ...entry, label: "Google", sealed: { [dev.id]: box } })).status, 200);
  const secret = await vc.open(entry, dev.id, k.ecdh.privateKey, (await call(`/api/vault/sealed/${entry.id}?device=${dev.id}`)).body);
  const signIn = (who?: string) => call("/api/vms/desk1/signin", { entry: entry.id, ...secret }, who);
  page.shown = "https://accounts.google.com/v3/signin/identifier";

  // While Claude drives, nothing is offered and nothing is typed.
  const idle = (await call("/api/vms/desk1/signin")).body;
  assert.deepEqual([idle.ended, idle.entries], [true, []]);
  assert.match((await signIn()).body.error, /Take over the desktop first/);
  // Owner only: neither a stranger nor whoever holds a handoff link to this very desktop gets in.
  const h = await core.requestHuman({ sessionId: "s", label: "claude" }, "desk1", "Have a look");
  const redeemed = await fetch(base + new URL(h.link).pathname, { redirect: "manual" });
  const guest = redeemed.headers.get("set-cookie")!.split(";")[0];
  for (const who of ["", guest]) {
    assert.equal((await call("/api/vms/desk1/signin", undefined, who)).status, 401);
    assert.equal((await signIn(who)).status, 401);
  }
  core.finishHandoff(h.id, null);

  // Taken over in the app: the open page's sign-in is offered, as in a handoff.
  assert.equal((await call("/api/vms/desk1/takeover", {})).status, 200);
  const offer = (await call("/api/vms/desk1/signin")).body;
  assert.deepEqual([offer.ended, offer.host, offer.entries.map((e: any) => e.id)], [false, "accounts.google.com", [entry.id]]);
  const started = await signIn();
  assert.equal(started.status, 200);
  assert.equal(started.body.handoff, "");
  assert.equal((await finish(started.body)).status, "signed_in");
  assert.equal(site.typed.find((t) => t.selector === PASSWORD_FIELD)?.text, SECRET);
  // The owner keeps the desktop: Claude has it again only once they hand it back.
  assert.equal(core.getVm("desk1")!.controller, "human");
  assert.deepEqual((await call("/api/vms/desk1/signin")).body.attempts.map((x: any) => x.status), ["signed_in"]);

  // A few attempts per site at a time, so a wrong password isn't sent until the site locks the account.
  for (const id of ["sgn_earlier01", "sgn_earlier02"]) db.run("INSERT INTO signins (id, vm, handoff, entry, label, status, step, started_at) VALUES (?, 'desk1', '', ?, 'Google', 'failed', '', ?)", id, entry.id, Date.now());
  assert.match((await signIn()).body.error, /3 sign-in attempts on google\.com/);

  // Handed back: the panel ends, and nothing more is typed.
  assert.equal((await call("/api/vms/desk1/release", {})).status, 200);
  const after = (await call("/api/vms/desk1/signin")).body;
  assert.deepEqual([after.ended, after.entries], [true, []]);
  assert.match((await signIn()).body.error, /Take over the desktop first/);
  assert.equal(site.typed.filter((t) => t.selector === PASSWORD_FIELD).length, 1);
});
