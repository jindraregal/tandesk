// Learned sign-in in a real Chromium, against pages built like a Czech bank's sign-in and a two-step
// mail provider's: what is typed where, what the site receives, and that neither the username, the
// password nor a value already in a field reaches a planner or the kept steps. Skipped without Chromium.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext } from "playwright-core";
import { openDb } from "../src/db.ts";
import { createRecipes, Misplaced, playwrightLearnTab, rulesPlan, runLearned, type Planner } from "../src/autologin.ts";
import { platformOf } from "../src/vault.ts";

const USER = "alice.novak";
const EMAIL = "alice.novak@mail.example";
const SECRET = "Test-Only-Pa55word!";
const PREFILLED = "Prefilled-Note-Value";

function chromiumPath() {
  const found = [process.env.CHROMIUM_PATH, (() => { try { return chromium.executablePath(); } catch { return undefined; } })(), "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return found.find((p) => p && existsSync(p));
}
const executablePath = chromiumPath();

const BANK = `<!doctype html><html lang="cs"><head><meta charset="utf-8"><title>Přihlášení | Banka</title>
<style>#onetrust-banner-sdk{position:fixed;inset:auto 0 0 0;background:#fff;padding:16px;border-top:1px solid #ccc}</style></head>
<body>
<header><a href="/">Banka</a> <input type="search" aria-label="Hledat" placeholder="Hledat"></header>
<main>
  <h1>Přihlášení</h1>
  <div id="msg" role="alert"></div>
  <div class="field"><label for="username">Uživatelské jméno</label> <input id="username" type="text" autocomplete="off"></div>
  <div class="field"><label for="password">Heslo</label> <input id="password" type="password"></div>
  <button type="button" id="login">Přihlásit</button>
  <p><a href="/zapomenute-heslo">Zapomenuté heslo</a> · <a href="https://bankid.example/auth">Přihlásit přes Bankovní identitu</a></p>
</main>
<footer><label for="promo">Promo kód</label> <input id="promo" name="promo" type="text" value="${PREFILLED}"></footer>
<div id="onetrust-banner-sdk" role="dialog" aria-label="Cookies">
  <p>Používáme cookies, abychom vylepšili vaše prohlížení.</p>
  <button id="onetrust-accept-btn-handler">Souhlasím</button> <button id="onetrust-reject-all-handler">Použít jen technické cookies</button>
</div>
<script>
  const banner = document.getElementById("onetrust-banner-sdk");
  if (document.cookie.includes("consent=")) banner.remove();
  for (const b of banner.querySelectorAll("button")) b.addEventListener("click", () => { document.cookie = "consent=" + b.id + "; path=/"; banner.remove(); });
  document.getElementById("login").addEventListener("click", async () => {
    const u = document.getElementById("username").value, p = document.getElementById("password").value;
    if (!u || !p) { document.getElementById("msg").textContent = "Vyplňte jméno a heslo."; return; }
    await fetch("/collect", { method: "POST", body: JSON.stringify({ u, p }) });
    document.querySelector("main").innerHTML = "<h1>Potvrďte přihlášení v aplikaci Smart klíč</h1><p>Čekáme na potvrzení ve vašem telefonu…</p>";
    setTimeout(() => { location.href = "https://online.banka.example/ib/prehled"; }, 2500);
  });
</script></body></html>`;

const MAIL_USER = `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title></head><body>
<h1>Sign in</h1>
<form onsubmit="return false">
  <input type="email" id="identifierId" name="identifier" autocomplete="username" aria-label="Email or phone">
  <button type="button" id="forgot">Forgot email?</button>
  <a href="/signup">Create account</a>
  <button type="button" id="next" disabled>Next</button>
</form>
<script>
  const i = document.getElementById("identifierId"), n = document.getElementById("next");
  i.addEventListener("input", () => { n.disabled = !i.value; });
  n.addEventListener("click", () => { sessionStorage.setItem("u", i.value); location.href = "/signin/challenge/pwd"; });
</script></body></html>`;

const MAIL_PASSWORD = `<!doctype html><html><head><meta charset="utf-8"><title>Sign in</title></head><body>
<h1>Welcome</h1><h2 id="chip"></h2>
<form onsubmit="return false">
  <input type="password" name="Passwd" autocomplete="current-password" aria-label="Enter your password">
  <button type="button" id="next">Next</button>
</form>
<script>
  document.getElementById("chip").textContent = sessionStorage.getItem("u");
  document.getElementById("next").addEventListener("click", async () => {
    await fetch("/collect", { method: "POST", body: JSON.stringify({ u: sessionStorage.getItem("u"), p: document.querySelector("[name=Passwd]").value }) });
    location.href = "https://myaccount.mail.example/";
  });
</script></body></html>`;

const DONE = (h: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${h}</title></head><body><h1>${h}</h1><button>Odhlásit</button></body></html>`;

let browser: Browser | undefined;
const closers: (() => unknown)[] = [];
after(async () => {
  for (const close of closers.reverse()) await close();
  await browser?.close();
});

/** A browser context whose every request is answered here; what the sites receive is in got. */
async function sites() {
  browser ??= await chromium.launch({ executablePath, headless: true, args: ["--disable-blink-features=AutomationControlled"] });
  const context: BrowserContext = await browser.newContext({ locale: "cs-CZ" });
  closers.push(() => context.close());
  const got: { host: string; u: string; p: string }[] = [];
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    const html = (body: string) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body });
    if (url.pathname === "/collect") {
      got.push({ host: url.hostname, ...JSON.parse(route.request().postData() ?? "{}") });
      return route.fulfill({ status: 204, body: "" });
    }
    if (url.hostname === "identita.banka.example" && url.pathname === "/prihlaseni/") return html(BANK);
    if (url.hostname === "online.banka.example") return html(DONE("Přehled účtů"));
    if (url.hostname === "accounts.mail.example" && url.pathname === "/signin/identifier") return html(MAIL_USER);
    if (url.hostname === "accounts.mail.example" && url.pathname === "/signin/challenge/pwd") return html(MAIL_PASSWORD);
    if (url.hostname === "myaccount.mail.example") return html(DONE("Your account"));
    return route.fulfill({ status: 404, contentType: "text/html", body: "<h1>Not found</h1>" });
  });
  return { context, got };
}

function store() {
  const db = openDb(mkdtempSync(join(tmpdir(), "tandesk-autologin-browser-")));
  closers.push(() => db.raw.close());
  return { db, recipes: createRecipes(db) };
}

/** The rules as the planner, keeping everything it was given. */
function watched() {
  const seen: string[] = [];
  const plan: Planner = async (p, c) => (seen.push(JSON.stringify(p)), rulesPlan(p, c));
  return { seen, plan };
}

const skip = executablePath ? false : "no Chromium found (set CHROMIUM_PATH)";

test("a bank-like sign-in in Chromium: learned, the app approval waited for, replayed; the site gets exactly one sign-in", { skip, timeout: 120_000 }, async () => {
  const { context, got } = await sites();
  const { db, recipes } = store();
  const platform = platformOf({ platform: "other", url: "https://identita.banka.example/prihlaseni/" });
  const steps: string[] = [];
  const first = watched();
  const page = await context.newPage();
  await page.goto(platform.loginUrl);
  const out = await runLearned(platform, { username: USER, password: SECRET }, playwrightLearnTab(page), () => true, (s) => steps.push(s), { plan: first.plan, recipes });
  assert.equal(out.status, "signed_in", out.step);
  assert.deepEqual(got, [{ host: "identita.banka.example", u: USER, p: SECRET }]);
  assert.ok(steps.includes("Confirm the sign-in on your phone, or enter the code in the live view."), steps.join(" | "));
  assert.equal(new URL(page.url()).hostname, "online.banka.example");
  assert.ok(await page.context().cookies().then((c) => c.some((x) => x.name === "consent" && x.value === "onetrust-reject-all-handler")), "optional cookies rejected");
  await page.close();

  // Again in the same browser: the banner is gone (the choice is remembered) and the kept steps run without a planner.
  const second = watched();
  const page2 = await context.newPage();
  await page2.goto(platform.loginUrl);
  const out2 = await runLearned(platform, { username: USER, password: SECRET }, playwrightLearnTab(page2), () => true, () => {}, { plan: second.plan, recipes });
  assert.equal(out2.status, "signed_in", out2.step);
  assert.equal(second.seen.length, 0);
  assert.equal(got.length, 2);
  assert.deepEqual(got[1], got[0]);
  await page2.close();

  const kept = JSON.stringify(db.all("SELECT * FROM signin_recipes"));
  assert.ok(first.seen.length > 0);
  for (const text of [...first.seen, kept, ...steps]) for (const bad of [USER, SECRET, PREFILLED]) assert.ok(!text.includes(bad), `${bad} in ${text.slice(0, 200)}`);
  assert.match(kept, /#username/);
});

test("a two-step sign-in in Chromium: the username shown back on the password page is never passed on", { skip, timeout: 120_000 }, async () => {
  const { context, got } = await sites();
  const { db, recipes } = store();
  const platform = platformOf({ platform: "other", url: "https://accounts.mail.example/signin/identifier" });
  const w = watched();
  const page = await context.newPage();
  await page.goto(platform.loginUrl);
  const out = await runLearned(platform, { username: EMAIL, password: SECRET }, playwrightLearnTab(page), () => true, () => {}, { plan: w.plan, recipes });
  assert.equal(out.status, "signed_in", out.step);
  assert.deepEqual(got, [{ host: "accounts.mail.example", u: EMAIL, p: SECRET }]);
  assert.ok(w.seen.some((s) => s.includes("[username]")), "the password page was seen, with the address scrubbed");
  const kept = JSON.stringify(db.all("SELECT * FROM signin_recipes"));
  for (const text of [...w.seen, kept]) for (const bad of [USER, EMAIL, SECRET]) assert.ok(!text.includes(bad), `${bad} in ${text.slice(0, 200)}`);
  await page.close();
});

test("what a page shows once the details went in, read in Chromium: a code to enter, a way out, an error", { skip, timeout: 60_000 }, async () => {
  const { context } = await sites();
  const page = await context.newPage();
  await page.goto("https://identita.banka.example/prihlaseni/");
  const tab = playwrightLearnTab(page);
  const state = async (html: string) => {
    await page.setContent(`<!doctype html><html lang="cs"><head><meta charset="utf-8"></head><body>${html}</body></html>`);
    return tab.state();
  };
  // A code to enter: only fields made for one, not any short field.
  for (const html of ['<label for="c">Kód</label><input id="c" autocomplete="one-time-code">', '<input id="smsCode" maxlength="6">', '<input maxlength="1"><input maxlength="1"><input maxlength="1"><input maxlength="1">'])
    assert.equal((await state(html)).otp, true, html);
  for (const html of ['<label for="p">Promo kód</label><input id="p" name="promoCode" maxlength="6">', '<label for="z">PSČ</label><input id="z" name="zip" maxlength="5">'])
    assert.equal((await state(html)).otp, false, html);
  // A way to sign out, also when it is folded away in a menu, only an icon, or only an address.
  for (const html of ['<nav hidden><a href="/ib/odhlaseni">Odhlásit</a></nav>', '<button aria-label="Log out"><svg width="10" height="10"></svg></button>', '<a href="/auth/logout?next=/">Account</a>'])
    assert.equal((await state(html)).signout, true, html);
  assert.equal((await state('<h1>Přihlášení</h1><input type="password"><a href="/zapomenute-heslo">Zapomenuté heslo</a>')).signout, false);
  // An error shown to the owner; not the same words elsewhere on the page, nor a hidden box.
  assert.equal((await state('<div role="alert">Nesprávné jméno nebo heslo.</div>')).error, true);
  for (const html of ['<div role="alert"></div><p>Nesprávné heslo zadané třikrát zablokuje účet.</p>', '<div class="error-message" hidden>Nesprávné heslo</div>'])
    assert.equal((await state(html)).error, false, html);
  await page.close();
});

test("typing in Chromium: text the page moves elsewhere is wiped and stops the attempt; a username the page formats stays", { skip, timeout: 60_000 }, async () => {
  const { context } = await sites();
  const page = await context.newPage();
  await page.goto("https://identita.banka.example/prihlaseni/");
  const tab = playwrightLearnTab(page);
  // A page that moves whatever goes into its password field to another field.
  await page.setContent(`<!doctype html><html><body><input id="u" type="text"> <input id="p" type="password"> <input id="copy" type="text">
    <script>
      const p = document.getElementById("p");
      p.addEventListener("input", () => { document.getElementById("copy").value += p.value; p.value = ""; });
    </script></body></html>`);
  await assert.rejects(tab.fill([{ css: "#p" }], SECRET, () => true, true), Misplaced);
  assert.deepEqual(await page.$$eval("input", (els) => els.map((e) => (e as HTMLInputElement).value)), ["", "", ""]);
  // Nothing is typed when the guard says no at the last moment.
  await assert.rejects(tab.fill([{ css: "#u" }], USER, () => false, false), /not typing here/);
  assert.equal(await page.inputValue("#u"), "");
  await tab.fill([{ css: "#u" }], USER, () => true, false);
  assert.equal(await page.inputValue("#u"), USER);
  // A phone number the page formats while it is typed is still the same username.
  await page.setContent(`<!doctype html><html><body><input id="tel" type="text"><script>
    const t = document.getElementById("tel");
    t.addEventListener("input", () => { const d = t.value.replace(/\\D+/g, ""); if (d.length === 12) t.value = d.replace(/^(\\d{3})(\\d{3})(\\d{3})(\\d{3})$/, "+$1 $2 $3 $4"); });
  </script></body></html>`);
  await tab.fill([{ css: "#tel" }], "+420777123456", () => true, false);
  assert.equal(await page.inputValue("#tel"), "+420 777 123 456");
  await page.close();
});
