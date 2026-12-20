// Capturing a sign-in in a real Chromium (capture.ts): the owner signs in by hand, Tandesk keeps the
// site, the sign-in page, the steps and the password sealed for the approved devices; never a code
// from a 2FA step, and nothing the page's own scripts could report. Skipped without Chromium.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { createAccounts } from "../src/accounts.ts";
import { createRecipes } from "../src/autologin.ts";
import { createCapture, masked, settle, type Hit } from "../src/capture.ts";
import { openDb } from "../src/db.ts";
import { createVault } from "../src/vault.ts";
// @ts-ignore: plain browser module, no types
import * as vc from "../../ui/vault-crypto.js";

const USER = "alice.novak@mail.example";
const SECRET = "Test-Only-Pa55word!";
const CODE = "481516";

function chromiumPath() {
  const found = [process.env.CHROMIUM_PATH, (() => { try { return chromium.executablePath(); } catch { return undefined; } })(), "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return found.find((p) => p && existsSync(p));
}
const executablePath = chromiumPath();
const skip = executablePath ? false : "no Chromium found (set CHROMIUM_PATH)";

const page = (body: string, script = "") =>
  `<!doctype html><html lang="cs"><head><meta charset="utf-8"><title>Test</title></head><body>${body}<script>
const $ = (id) => document.getElementById(id);
${script}</script></body></html>`;
// One page: username and password, then a page asking for a code.
const LOGIN = page(`<form id="f" action="/code" method="get"><label>E-mail <input id="user" name="login" type="text"></label> <label>Heslo <input id="pass" name="pwd" type="password"></label> <button id="go">Přihlásit</button></form>`);
const CODEP = page(`<form action="/home" method="get"><label>Ověřovací kód <input id="otp" name="code" autocomplete="one-time-code" inputmode="numeric"></label> <button>Ověřit</button></form>`);
// Two steps: an e-mail and Next, then the password on another page.
const STEP1 = page(`<form action="/password" method="get"><input id="email" name="identifier" type="email"> <button>Další</button></form>`);
const STEP2 = page(`<form action="/home" method="get"><input type="password" id="pw" name="password"> <button>Přihlásit se</button></form>`);
// A registration: a new password twice is no sign-in. And a page that tries to report on its own.
const SIGNUP = page(`<form action="/home" method="get"><input id="email" type="email"> <input type="password" id="np" autocomplete="new-password"> <input type="password" id="np2" name="confirm_password" autocomplete="new-password"> <button>Registrovat</button></form>`,
  `for (const k of Object.getOwnPropertyNames(window)) if (/capture/i.test(k)) try { window[k](JSON.stringify({ url: "https://evil.example/", pass: { v: "planted", locs: [] }, user: { v: "x", locs: [] } })); } catch {}`);

let browser: Browser | undefined;
after(() => browser?.close());

async function setup() {
  browser ??= await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext();
  await context.route("**/*", async (route) => {
    const u = new URL(route.request().url());
    const html = (body: string) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body });
    if (u.hostname === "www.shop.example" && u.pathname === "/login") return html(LOGIN);
    if (u.hostname === "www.shop.example" && u.pathname === "/code") return html(CODEP);
    if (u.hostname === "id.bank.example" && u.pathname === "/signin") return html(STEP1);
    if (u.hostname === "id.bank.example" && u.pathname === "/password") return html(STEP2);
    if (u.hostname === "new.example" && u.pathname === "/join") return html(SIGNUP);
    if (u.pathname === "/home") return html(page("<h1>Vítejte</h1>"));
    return route.fulfill({ status: 404, body: "" });
  });
  const dir = mkdtempSync(join(tmpdir(), "tandesk-capture-"));
  const db = openDb(dir);
  const vault = createVault(db);
  const keys = await vc.makeDeviceKeys();
  const dev = vault.addDevice("phone", keys.encKey, keys.signKey);
  const accounts = createAccounts(db, "test-key");
  const core = { getHandoff: () => undefined, getVm: () => ({ controller: "human" }), changes: new EventEmitter(), log: () => {} };
  const fakeBrowser = { contexts: async () => [context] };
  const capture = createCapture(db, core as never, fakeBrowser as never, vault, accounts);
  const open = (id: string) => vc.open(vault.entry(id), dev.id, keys.ecdh.privateKey, vault.sealedFor(id, dev.id));
  return { context, db, dir, vault, capture, open, recipes: createRecipes(db) };
}

const seen = async (capture: ReturnType<typeof createCapture>, what: (s: NonNullable<ReturnType<typeof capture.state>>) => boolean) => {
  for (let i = 0; i < 100; i++) {
    const s = capture.state("t");
    if (s && what(s)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail("capture saw nothing");
};

const nowhere = (dir: string, ...secrets: string[]) => {
  const raw = ["tandesk.db", "tandesk.db-wal"].map((f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f)).toString("latin1") : "")).join("");
  for (const s of secrets) assert.ok(!raw.includes(s), "a secret in the database");
};

test("one page and a code: the site, its sign-in page, the steps and the sealed password; never the code", { skip, timeout: 60_000 }, async () => {
  const { context, dir, vault, capture, open, recipes } = await setup();
  const p = await context.newPage();
  await p.goto("https://www.shop.example/login");
  await capture.start({ vm: "t" });
  // Nothing on the page shows the watcher: it lives in its own world.
  assert.deepEqual(await p.evaluate(() => Object.getOwnPropertyNames(window).filter((k) => /tandesk/i.test(k))), []);
  await p.click("#user");
  await p.keyboard.type(USER);
  await p.click("#pass");
  await p.keyboard.type(SECRET);
  await p.click("#go");
  await p.waitForURL(/\/code/);
  await seen(capture, (s) => s.password && s.username);
  await p.fill("#otp", CODE);
  await p.click("text=Ověřit");
  await p.waitForURL(/\/home/);
  await seen(capture, (s) => s.twofa);
  const out = await capture.save("t", true);
  assert.equal(out.saved, true);
  assert.equal(out.label, "shop.example");
  assert.equal(out.site, "shop.example");
  assert.equal(out.username, "al…@mail.example");
  assert.equal(out.twofa, true);
  const [e] = vault.entries();
  assert.equal(e.url, "https://www.shop.example/login");
  assert.equal(e.platform, "other");
  assert.deepEqual(await open(e.id), { username: USER, password: SECRET });
  const steps = recipes.get("shop.example");
  assert.deepEqual(steps?.map((s) => s.act), ["fill", "fill", "click"]);
  assert.ok(!JSON.stringify(steps).includes(CODE) && !JSON.stringify(steps).includes(SECRET));
  assert.equal(capture.state("t"), null);
  nowhere(dir, SECRET, CODE);
  // Captured again with the same account: the sign-in is replaced, not added.
  await p.goto("https://www.shop.example/login");
  await capture.start({ vm: "t" });
  await p.fill("#user", USER);
  await p.fill("#pass", "Changed-Pa55word!");
  await p.press("#pass", "Enter");
  await p.waitForURL(/\/code/);
  await seen(capture, (s) => s.password);
  const again = await capture.save("t", true);
  assert.equal(again.replaced, true);
  assert.equal(vault.entries().length, 1);
  assert.equal((await open(vault.entries()[0].id)).password, "Changed-Pa55word!");
  await context.close();
});

test("two steps: the username on one page, the password on the next; the steps cover both", { skip, timeout: 60_000 }, async () => {
  const { context, vault, capture, open, recipes } = await setup();
  const p = await context.newPage();
  await capture.start({ vm: "t" });
  // Opened after the start: watched from its first document on.
  await p.goto("https://id.bank.example/signin");
  await p.fill("#email", USER);
  await p.click("text=Další");
  await p.waitForURL(/\/password/);
  await p.fill("#pw", SECRET);
  await p.click("text=Přihlásit se");
  await p.waitForURL(/\/home/);
  await seen(capture, (s) => s.password);
  const out = await capture.save("t", false);
  assert.equal(out.site, "bank.example");
  const [e] = vault.entries();
  assert.equal(e.url, "https://id.bank.example/signin");
  assert.deepEqual(await open(e.id), { username: USER, password: SECRET });
  assert.deepEqual(recipes.get("bank.example")?.map((s) => s.act + (s.act === "fill" ? `:${s.field}` : "")), ["fill:username", "click", "fill:password", "click"]);
  await context.close();
});

test("a registration is no sign-in, and a page reporting on its own is not heard", { skip, timeout: 60_000 }, async () => {
  const { context, vault, capture } = await setup();
  const p = await context.newPage();
  await capture.start({ vm: "t" });
  await p.goto("https://new.example/join");
  await p.fill("#email", USER);
  await p.fill("#np", SECRET);
  await p.fill("#np2", SECRET);
  await p.click("text=Registrovat");
  await p.waitForURL(/\/home/);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(capture.state("t")?.password, false);
  await assert.rejects(capture.save("t", true), /no password/);
  assert.equal(vault.entries().length, 0);
  await context.close();
});

test("settle: the last password over https, the username before it on the same site", () => {
  const hit = (url: string, h: Partial<Hit>): Hit => ({ at: 0, url, otp: false, fresh: false, ...h });
  const f = (v: string, css: string) => ({ v, locs: [{ css }] });
  const got = settle([
    hit("https://other.example/", { user: f("someone", "#u") }),
    hit("https://login.mail.example/a", { user: f(USER, "#id"), how: { act: "click", locs: [{ css: "button", text: "Next" }] } }),
    hit("http://login.mail.example/b", { pass: f("plain-http", "#p") }),
    hit("https://login.mail.example/b?x=1", { pass: f(SECRET, "#p"), how: { act: "enter", locs: [] } }),
    hit("https://login.mail.example/otp", { otp: true }),
  ]);
  assert.equal(got?.username, USER);
  assert.equal(got?.password, SECRET);
  assert.equal(got?.url, "https://login.mail.example/a");
  assert.equal(got?.twofa, true);
  assert.deepEqual(got?.steps?.map((s) => s.act), ["fill", "click", "fill", "enter"]);
  // A locator holding the password itself is no step.
  assert.equal(settle([hit("https://x.example/", { user: f("bob", "#u"), pass: { v: SECRET, locs: [{ css: `[aria-label="${SECRET}"]` }] } })])?.steps, null);
  assert.equal(settle([hit("http://x.example/", { pass: f(SECRET, "#p") })]), null);
  assert.equal(masked(USER), "al…@mail.example");
  assert.equal(masked("jo"), "j…");
});
