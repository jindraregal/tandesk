// Filling by hand in a real Chromium (fill.ts): what goes where from the field with the cursor, what
// the site receives, and what gets nothing: no sign-in field, another kind of field, a page outside
// the sign-in's site until the owner allows its host, plain http, a page that moves the text.
// Skipped without Chromium.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { Misplaced } from "../src/autologin.ts";
import { UserError } from "../src/core.ts";
import { fillFocused } from "../src/fill.ts";

const USER = "alice.novak@mail.example"; // an address: type=email fields refuse anything else on submit
const SECRET = "Test-Only-Pa55word!";
const creds = { username: USER, password: SECRET };

function chromiumPath() {
  const found = [process.env.CHROMIUM_PATH, (() => { try { return chromium.executablePath(); } catch { return undefined; } })(), "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return found.find((p) => p && existsSync(p));
}
const executablePath = chromiumPath();
const skip = executablePath ? false : "no Chromium found (set CHROMIUM_PATH)";

const page = (body: string, script = "") =>
  `<!doctype html><html lang="cs"><head><meta charset="utf-8"><title>Test</title></head><body>${body}<script>
const send = (u, p) => fetch("/collect", { method: "POST", body: JSON.stringify({ u, p }) });
const $ = (id) => document.getElementById(id);
${script}</script></body></html>`;

// A single-page app's sign-in: fields with an id only, no name, no autocomplete and no form; the button
// or Enter in the password field signs in.
const PORTAL = page(
  `<header><input type="search" id="q" placeholder="Hledat"></header>
  <main><label for="username">Uživatelské jméno</label> <input id="username" type="text">
  <label for="password">Heslo</label> <input id="password" type="password">
  <input id="trap" type="text" style="display:none">
  <button type="button" id="login">Login</button>
  <textarea id="note"></textarea></main>`,
  `$("login").addEventListener("click", () => send($("username").value, $("password").value));
document.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.id === "password") send($("username").value, $("password").value); });`,
);
// The first step of a two-step sign-in: a username and Next.
const STEP = page(`<form id="f"><input id="email" type="email"><button>Next</button></form>`, `$("f").addEventListener("submit", (e) => { e.preventDefault(); send($("email").value, ""); });`);
// A shop whose sign-in form is a frame from another site.
const SHOP = page(`<h1>Shop</h1><iframe src="https://login.idp.example/frame" width="420" height="200"></iframe>`);
const IDP = page(
  `<form id="f"><input id="user" type="email" autocomplete="username"> <input id="pass" type="password" autocomplete="current-password"> <button>Sign in</button></form>`,
  `$("f").addEventListener("submit", (e) => { e.preventDefault(); send($("user").value, $("pass").value); });`,
);
// A page that moves what is typed into its password field to another field.
const MOVER = page(
  `<input id="username" type="text"> <input id="decoy" type="text"> <input id="password" type="password">`,
  `$("password").addEventListener("input", () => { $("decoy").value = $("password").value; $("password").value = ""; $("decoy").focus(); });`,
);
// Fields in a web component's shadow root.
const SHADOW = page(
  `<sign-in></sign-in>`,
  `customElements.define("sign-in", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<input id="u" type="text"> <input id="p" type="password">'; } });`,
);

let browser: Browser | undefined;
after(() => browser?.close());

/** A tab whose every request is answered here; what the sites receive is in got. */
async function tab(url: string) {
  browser ??= await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext();
  const got: { host: string; u: string; p: string }[] = [];
  await context.route("**/*", async (route) => {
    const u = new URL(route.request().url());
    const html = (body: string) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body });
    if (u.pathname === "/collect") {
      got.push({ host: u.hostname, ...JSON.parse(route.request().postData() ?? "{}") });
      return route.fulfill({ status: 204, body: "" });
    }
    if (u.hostname === "ppm.portal.example" || u.hostname === "plain.example") return html(PORTAL);
    if (u.hostname === "step.example") return html(STEP);
    if (u.hostname === "shop.example") return html(SHOP);
    if (u.hostname === "login.idp.example") return html(IDP);
    if (u.hostname === "mover.example") return html(MOVER);
    if (u.hostname === "shadow.example") return html(SHADOW);
    return route.fulfill({ status: 404, body: "" });
  });
  const p = await context.newPage();
  await p.goto(url);
  return { p, got, close: () => context.close() };
}

const on = (...hosts: string[]) => (url: string) => hosts.includes(new URL(url).hostname);
const live = () => true;
const value = (p: Page, sel: string) => p.locator(sel).inputValue();
const blur = (p: Page) => p.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(check(), "timed out");
};

test("the cursor in the username field of a sign-in without a form: both go in, Enter signs in", { skip, timeout: 60_000 }, async () => {
  const { p, got, close } = await tab("https://ppm.portal.example/");
  await p.focus("#username");
  const out = await fillFocused(p, "all", creds, { allowed: on("ppm.portal.example"), live });
  assert.deepEqual(out, { status: "filled", filled: ["username", "password"], entered: true, host: "ppm.portal.example" });
  await until(() => got.length === 1);
  assert.deepEqual(got, [{ host: "ppm.portal.example", u: USER, p: SECRET }]);
  assert.deepEqual([await value(p, "#q"), await value(p, "#trap"), await value(p, "#note")], ["", "", ""]);
  assert.equal(await p.locator("[data-tandesk-fill]").count(), 0);
  await close();
});

test("one at a time: the username, the password, also with no field tapped; what was there is replaced", { skip, timeout: 60_000 }, async () => {
  const { p, got, close } = await tab("https://ppm.portal.example/");
  const opts = { allowed: on("ppm.portal.example"), live };
  await p.focus("#username");
  assert.deepEqual(await fillFocused(p, "username", creds, opts), { status: "filled", filled: ["username"], entered: false, host: "ppm.portal.example" });
  assert.deepEqual([await value(p, "#username"), await value(p, "#password")], [USER, ""]);
  // The cursor still in the username field: the password goes into the password field after it.
  assert.deepEqual(await fillFocused(p, "password", creds, opts), { status: "filled", filled: ["password"], entered: false, host: "ppm.portal.example" });
  assert.equal(await value(p, "#password"), SECRET);
  // Nothing tapped: the page's password field, and the text field before it.
  await blur(p);
  await fillFocused(p, "username", { username: "bob", password: "" }, opts);
  await blur(p);
  await fillFocused(p, "password", { username: "", password: "other-Pa55" }, opts);
  assert.deepEqual([await value(p, "#username"), await value(p, "#password"), await value(p, "#q")], ["bob", "other-Pa55", ""]);
  assert.equal(got.length, 0);
  await close();
});

test("a field not for signing in gets nothing; a password needs a password field", { skip, timeout: 60_000 }, async () => {
  const { p, close } = await tab("https://ppm.portal.example/");
  const opts = { allowed: on("ppm.portal.example"), live };
  for (const sel of ["#q", "#note"]) {
    await p.focus(sel);
    await assert.rejects(fillFocused(p, "all", creds, opts), (e: Error) => e instanceof UserError && /isn't for a username or password/.test(e.message));
  }
  assert.deepEqual([await value(p, "#q"), await value(p, "#username"), await value(p, "#password"), await value(p, "#note")], ["", "", "", ""]);
  await close();

  // The first step of a two-step sign-in: no password field, so all means the username and Next.
  const step = await tab("https://step.example/");
  await step.p.focus("#email");
  await assert.rejects(fillFocused(step.p, "password", creds, { allowed: on("step.example"), live }), /no password field/);
  assert.equal(await value(step.p, "#email"), "");
  assert.deepEqual(await fillFocused(step.p, "all", creds, { allowed: on("step.example"), live }), { status: "filled", filled: ["username"], entered: true, host: "step.example" });
  await until(() => step.got.length === 1);
  assert.deepEqual(step.got, [{ host: "step.example", u: USER, p: "" }]);
  await step.close();
});

test("a sign-in form in a frame from another site: nothing until its host is allowed, then filled there", { skip, timeout: 60_000 }, async () => {
  const { p, got, close } = await tab("https://shop.example/");
  const frame = p.frameLocator("iframe");
  await frame.locator("#user").waitFor();
  await frame.locator("#user").focus();
  assert.deepEqual(await fillFocused(p, "all", creds, { allowed: on("shop.example"), live }), { status: "confirm", host: "login.idp.example" });
  assert.deepEqual([await frame.locator("#user").inputValue(), await frame.locator("#pass").inputValue()], ["", ""]);
  assert.equal(got.length, 0);
  const out = await fillFocused(p, "all", creds, { allowed: on("shop.example", "login.idp.example"), live });
  assert.deepEqual(out, { status: "filled", filled: ["username", "password"], entered: true, host: "login.idp.example" });
  await until(() => got.length === 1);
  assert.deepEqual(got, [{ host: "login.idp.example", u: USER, p: SECRET }]);
  await close();
});

test("plain http, and a desktop handed back meanwhile, get nothing", { skip, timeout: 60_000 }, async () => {
  const plain = await tab("http://plain.example/");
  await plain.p.focus("#username");
  await assert.rejects(fillFocused(plain.p, "all", creds, { allowed: () => true, live }), /only into https/);
  assert.deepEqual([await value(plain.p, "#username"), await value(plain.p, "#password")], ["", ""]);
  await plain.close();

  const { p, got, close } = await tab("https://ppm.portal.example/");
  await p.focus("#username");
  await assert.rejects(fillFocused(p, "all", creds, { allowed: on("ppm.portal.example"), live: () => false }), /page changed/);
  assert.deepEqual([await value(p, "#username"), await value(p, "#password"), got.length], ["", "", 0]);
  await close();
});

test("a page that moves the password elsewhere: cleared from every field, and stopped", { skip, timeout: 60_000 }, async () => {
  const { p, close } = await tab("https://mover.example/");
  await p.focus("#password");
  await assert.rejects(fillFocused(p, "password", creds, { allowed: on("mover.example"), live }), (e: Error) => e instanceof Misplaced);
  assert.deepEqual([await value(p, "#decoy"), await value(p, "#password"), await value(p, "#username")], ["", "", ""]);
  await close();
});

test("fields in a shadow root", { skip, timeout: 60_000 }, async () => {
  const { p, close } = await tab("https://shadow.example/");
  await p.locator("#u").focus();
  assert.deepEqual(await fillFocused(p, "all", creds, { allowed: on("shadow.example"), live }), { status: "filled", filled: ["username", "password"], entered: true, host: "shadow.example" });
  assert.deepEqual([await value(p, "#u"), await value(p, "#p")], [USER, SECRET]);
  await close();
});
