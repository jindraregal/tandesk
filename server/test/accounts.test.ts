// Accounts used per service (accounts.ts): which service a Google sign-in page is for, when an
// account counts as the usual one, the order the sign-in panel offers, and, in a real Chromium,
// picks counted from Google's account chooser and the usual account tried before the owner is asked.
// The browser part is skipped without Chromium.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { createAccounts, serviceOf } from "../src/accounts.ts";
import { openDb } from "../src/db.ts";
import { createSignIn } from "../src/signin.ts";
import { createVault } from "../src/vault.ts";

const closers: (() => unknown)[] = [];
after(async () => {
  for (const close of closers) await close();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "tandesk-accounts-"));
  const db = openDb(dir);
  closers.push(() => db.raw.close());
  return { dir, db, accounts: createAccounts(db, "test-signing-key") };
}

const A = "alice.novak@mail.example";
const B = "alice.work@firma.example";
// Google's chooser as claude.ai's "Continue with Google" opens it: the site is deep in `continue`.
const CLAUDE_CHOOSER =
  "https://accounts.google.com/v3/signin/accountchooser?continue=https%3A%2F%2Faccounts.google.com%2Fsignin%2Foauth%2Flegacy%2Fconsent%3Fclient_id%3D123.apps.googleusercontent.com%26redirect_uri%3Dhttps%253A%252F%252Fclaude.ai%252Fapi%252Fauth%252Fcallback%252Fgoogle%26scope%3Dhttps%253A%252F%252Fwww.googleapis.com%252Fauth%252Fuserinfo.email&flowName=GeneralOAuthFlow";

test("a Google sign-in page is for the site it returns to, else Google; any other page for its own site", () => {
  assert.equal(serviceOf(CLAUDE_CHOOSER), "claude.ai");
  assert.equal(serviceOf("https://accounts.google.com/ServiceLogin?service=youtube&continue=https://www.youtube.com/signin%3Faction_handle_signin%3Dtrue"), "youtube.com");
  assert.equal(serviceOf("https://accounts.google.com/v3/signin/identifier?continue=https%3A%2F%2Fmail.google.com%2Fmail%2F"), "google.com");
  assert.equal(serviceOf("https://accounts.google.com/v3/signin/accountchooser?scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive"), "google.com");
  assert.equal(serviceOf("https://login.hornbach.cz/prihlaseni?next=https://evil.example/"), "hornbach.cz");
  for (const url of ["", "about:blank", "http://accounts.google.com/", "nonsense"]) assert.equal(serviceOf(url), "", url);
});

test("the usual account: at least 3 uses and three quarters of the service's, and only if the page lists it", () => {
  const { dir, db, accounts } = setup();
  const use = (service: string, who: string, n: number) => {
    for (let i = 0; i < n; i++) accounts.record(service, who);
  };
  assert.equal(accounts.usual(["claude.ai"], [A, B]), null);
  use("claude.ai", A, 2);
  assert.deepEqual(accounts.usual(["claude.ai"], [A, B]), { identity: A, uses: 2, total: 2, usual: false });
  use("claude.ai", A, 1);
  assert.equal(accounts.usual(["claude.ai"], [B.toUpperCase(), ` ${A.toUpperCase()}`])?.usual, true, "case and spaces don't matter");
  use("claude.ai", B, 2);
  assert.deepEqual(accounts.usual(["claude.ai"], [A, B]), { identity: A, uses: 3, total: 5, usual: false });
  use("claude.ai", A, 3);
  assert.equal(accounts.usual(["claude.ai"], [A, B])?.usual, true);
  // Signed out of the usual account here: the other one is only a hint.
  assert.deepEqual(accounts.usual(["claude.ai"], [B]), { identity: B, uses: 2, total: 8, usual: false });
  // A service never seen falls back to the next one asked for.
  use("google.com", B, 4);
  assert.equal(accounts.usual(["youtube.com", "google.com"], [A, B])?.identity, B);
  // Only HMACs are kept: no address in the database.
  db.raw.exec("PRAGMA wal_checkpoint(FULL)");
  for (const f of ["tandesk.db", "tandesk.db-wal"].map((f) => join(dir, f)).filter(existsSync)) for (const who of [A, B]) assert.ok(!readFileSync(f).includes(who), f);
  assert.notEqual(createAccounts(db, "another-key").accountId(A), accounts.accountId(A));
});

test("the sign-in panel offers the account used most for the service first", async () => {
  const { db, accounts } = setup();
  for (const id of ["ent_googlea01", "ent_googleb01"]) db.run("INSERT INTO vault_entries (id, platform, label, url, enabled, created_at, updated_at) VALUES (?, 'google', 'Google', NULL, 1, 0, 0)", id);
  // Signed in through the vault: A twice to Google itself, B once, from claude.ai's sign-in.
  accounts.recordId("google.com", accounts.accountId(A), "ent_googlea01");
  accounts.recordId("google.com", accounts.accountId(A), "ent_googlea01");
  accounts.recordId("google.com", accounts.accountId(B), "ent_googleb01");
  accounts.recordId("claude.ai", accounts.accountId(B), "ent_googleb01");
  let shown = "";
  const signin = createSignIn(db, {} as any, { peekUrl: async () => shown } as any, createVault(db), undefined, { accounts });
  const offered = async (url: string) => {
    shown = url;
    return (await signin.suggest("desk1")).entries.map((e) => [e.id, e.uses]);
  };
  assert.deepEqual(await offered("https://accounts.google.com/v3/signin/identifier"), [["ent_googlea01", 2], ["ent_googleb01", 1]]);
  assert.deepEqual(await offered(CLAUDE_CHOOSER), [["ent_googleb01", 1], ["ent_googlea01", 0]]);
  // A deleted entry takes its link along; with no entry used for claude.ai left, Google's counts rank.
  db.run("DELETE FROM vault_entries WHERE id = 'ent_googleb01'");
  assert.deepEqual(db.all("SELECT entry FROM account_entries").map((r) => ({ ...(r as object) })), [{ entry: "ent_googlea01" }]);
  assert.deepEqual(await offered(CLAUDE_CHOOSER), [["ent_googlea01", 2]]);
});

// ---- in a real Chromium ----------------------------------------------------

function chromiumPath() {
  const found = [process.env.CHROMIUM_PATH, (() => { try { return chromium.executablePath(); } catch { return undefined; } })(), "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return found.find((p) => p && existsSync(p));
}
const executablePath = chromiumPath();
const skip = executablePath ? false : "no Chromium found (set CHROMIUM_PATH)";

/** Google's chooser, built like the real one: tiles with data-identifier; a signed-out one asks for the password. */
const chooser = (signedOut: string[] = []) => `<!doctype html><html><head><meta charset="utf-8"><title>Choose an account</title></head><body>
<h1>Choose an account</h1><p>to continue to Claude</p>
<ul>${[A, B].map((who) => `<li><div role="link" tabindex="0" data-identifier="${who}" data-out="${signedOut.includes(who)}">${who}${signedOut.includes(who) ? " · Signed out" : ""}</div></li>`).join("")}
<li><div role="link" tabindex="0">Use another account</div></li></ul>
<script>
for (const t of document.querySelectorAll("[data-identifier]")) t.addEventListener("click", () => {
  location.href = t.dataset.out === "true" ? "/v3/signin/challenge/pwd" : "https://claude.ai/api/auth/callback/google?code=x&authuser=0";
});
</script></body></html>`;
const PASSWORD_PAGE = `<!doctype html><html><body><h1>Welcome</h1><input type="password" name="Passwd" aria-label="Enter your password"></body></html>`;
/** Any other site, with a button that logs what the chooser's listener would, claiming a pick for claude.ai. */
const OTHER = (host: string) => `<!doctype html><html><body><h1>${host}</h1><button id="b">Hi</button><script>
document.getElementById("b").onclick = () => console.debug("tandesk:account-pick", ${JSON.stringify(B)}, ${JSON.stringify(CLAUDE_CHOOSER)});
</script></body></html>`;

async function chromiumSetup(signedOut: string[] = []) {
  const browser: Browser = await chromium.launch({ executablePath, headless: true });
  closers.unshift(() => browser.close());
  const context = await browser.newContext();
  const visits: string[] = [];
  await context.route(/^https:\/\//, async (route) => {
    const u = new URL(route.request().url());
    visits.push(u.hostname + u.pathname);
    const html = u.hostname === "accounts.google.com" ? (u.pathname.includes("challenge") ? PASSWORD_PAGE : chooser(signedOut)) : OTHER(u.hostname);
    await route.fulfill({ contentType: "text/html", body: html });
  });
  return { context, visits };
}

/** Polls until `check` holds, for console reports, which arrive a moment after the click. */
async function until(check: () => boolean, ms = 3000) {
  for (const t0 = Date.now(); !check() && Date.now() - t0 < ms; ) await new Promise((r) => setTimeout(r, 50));
  return check();
}

test("picks in Google's chooser are counted for the site it signs in to; another site counts nothing for it", { skip }, async () => {
  const { db, accounts } = setup();
  const { context } = await chromiumSetup();
  accounts.watch(context, "desk1");
  const page: Page = await context.newPage();
  const uses = () => db.all<{ service: string; uses: number }>("SELECT service, uses FROM account_uses ORDER BY service").map((r) => ({ ...r }));
  // The owner (or Claude) clicks A in the chooser: counted once, for claude.ai.
  await page.goto(CLAUDE_CHOOSER);
  await page.click(`[data-identifier="${A}"]`);
  await page.waitForURL(/claude\.ai/);
  assert.ok(await until(() => uses().length > 0));
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(uses(), [{ service: "claude.ai", uses: 1 }]);
  assert.equal(accounts.usual(["claude.ai"], [A, B])?.identity, A);
  // Another site that logs the same words, claiming a pick for claude.ai, is not believed.
  await page.goto("https://evil.example/");
  await page.click("#b");
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(uses(), [{ service: "claude.ai", uses: 1 }]);
});

test("request_human's first try: the usual account is clicked and signs in; signed out, the owner is asked", { skip }, async () => {
  const { db, accounts } = setup();
  for (let i = 0; i < 3; i++) accounts.record("claude.ai", A);
  accounts.record("claude.ai", B);
  const { context, visits } = await chromiumSetup();
  accounts.watch(context, "desk1");
  const page = await context.newPage();

  // Not a chooser: nothing is tried.
  await page.goto("https://claude.ai/login");
  assert.deepEqual(await accounts.tryUsual(page), { status: "none" });

  await page.goto(CLAUDE_CHOOSER);
  const out = await accounts.tryUsual(page);
  assert.ok(out.status === "signed_in" && out.identity === A && out.service === "claude.ai");
  assert.match(page.url(), /^https:\/\/claude\.ai\/api\/auth\/callback/);
  // The pick counts once, through the listener or by itself.
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(db.all<{ uses: number }>("SELECT uses FROM account_uses WHERE service = 'claude.ai' ORDER BY uses DESC").map((r) => r.uses), [4, 1]);

  // Signed out of the usual account: Google asks for the password, nothing is typed, the owner is asked.
  const signedOut = await chromiumSetup([A]);
  const page2 = await signedOut.context.newPage();
  await page2.goto(CLAUDE_CHOOSER);
  const failed = await accounts.tryUsual(page2, { waitMs: 3000 });
  assert.ok(failed.status === "failed" && /asks for a password/.test(failed.step));
  assert.equal(await page2.locator('input[type="password"]').inputValue(), "");
  assert.ok(signedOut.visits.some((v) => v.includes("challenge/pwd")));

  // No account used nearly always: nothing is clicked, the one used most is a hint.
  accounts.record("claude.ai", B);
  accounts.record("claude.ai", B);
  await page.goto(CLAUDE_CHOOSER);
  const before = visits.length;
  const none = await accounts.tryUsual(page);
  assert.deepEqual(none, { status: "none", hint: { identity: A, uses: 4, total: 7, usual: false } });
  assert.equal(visits.length, before);
});
