// Learned sign-in (autologin.ts) against fake sites: the rules, the page summary a planner gets, the
// kept steps, and whole attempts, with the username and the password checked to stay out of what a
// planner sees and what is kept.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import {
  checkSteps, claudePlanner, cleanSummary, createRecipes, pageOp, refused, rulesPlan, rulesPlanner, runLearned, signInButton,
  type LearnTab, type Locator, type PageEl, type PageSummary, type PlanContext, type Planner,
} from "../src/autologin.ts";
import { platformOf } from "../src/vault.ts";

const USER = "alice.novak";
const SECRET = "Test-Only-Pa55word!";
const creds = { username: USER, password: SECRET };
const closers: (() => void)[] = [];
after(() => closers.forEach((close) => close()));

function store() {
  const db = openDb(mkdtempSync(join(tmpdir(), "tandesk-autologin-")));
  closers.push(() => db.raw.close());
  return { db, recipes: createRecipes(db) };
}
const fastClock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
};

// ---- fake sites ----------------------------------------------------------------------------------

type El = { kind: PageEl["kind"]; css: string; type?: string; id?: string; name?: string; autocomplete?: string; label?: string; text?: string; host?: string; form?: number; consent?: boolean; fresh?: boolean; disabled?: () => boolean; press?: () => void };
type Stage = { url: string; els: El[]; headings?: string[]; alerts?: string[]; twofa?: boolean; onState?: () => void };

/** A site as a LearnTab: its stages hold fake elements, each found by its one CSS selector. */
function fakeSite(start: string) {
  const stages: Record<string, () => Stage> = {};
  let at = start;
  const typed: { css: string; text: string; url: string }[] = [];
  const pressed: string[] = [];
  const filled = new Set<string>();
  const cur = () => stages[at]();
  const go = (stage: string) => void ((at = stage), filled.clear());
  const find = (locs: Locator[]) => {
    const els = cur().els;
    for (const l of locs) {
      const m = els.filter((e) => e.css === l.css && (l.text === undefined || (e.text ?? "").toLowerCase() === l.text.toLowerCase()));
      if (m.length === 1) return m[0];
    }
    return null;
  };
  let closed = false;
  const tab: LearnTab = {
    url: () => cur().url,
    closed: () => closed,
    async summary(f) {
      const s = cur();
      const marked = new Set(f.map((locs) => find(locs)?.css));
      const els = s.els.map(({ css, press, disabled, form, ...e }, i): PageEl => ({
        ...e,
        i,
        tag: e.kind === "link" ? "a" : e.kind === "button" ? "button" : "input",
        form: form ?? 0,
        disabled: disabled?.() || undefined,
        filled: marked.has(css) || undefined,
        locs: [e.text && (e.kind === "button" || e.kind === "link") ? { css, text: e.text } : { css }],
      }));
      return { url: s.url, title: "Sign in", headings: s.headings ?? [], alerts: s.alerts ?? [], els };
    },
    async state() {
      const s = cur();
      s.onState?.();
      return {
        password: s.els.filter((e) => e.kind === "password").length,
        fresh: s.els.filter((e) => e.kind === "password" && e.fresh).length,
        otp: false,
        twofa: !!s.twofa,
        signout: s.els.some((e) => /odhlás|sign ?out|log ?out/i.test(e.text ?? "")),
        error: (s.alerts ?? []).some((a) => /nesprávn|incorrect|wrong|invalid|neplatn|failed/i.test(a)),
      };
    },
    async info(locs) {
      const e = find(locs);
      return e && { kind: e.kind, text: e.text ?? "", host: e.host ?? "", disabled: !!e.disabled?.(), consent: !!e.consent, fresh: !!e.fresh, id: e.id ?? "" };
    },
    async fill(locs, text, guard, password) {
      const e = find(locs);
      if (!e || e.kind !== (password ? "password" : "text") || !guard(cur().url)) throw new Error("not typing here");
      typed.push({ css: e.css, text, url: cur().url });
      filled.add(e.css);
    },
    async click(locs) {
      const e = find(locs);
      if (!e) throw new Error("gone");
      pressed.push(e.css);
      e.press?.();
    },
    async enter(locs) {
      const e = find(locs);
      if (!e) throw new Error("gone");
      pressed.push(`enter ${e.css}`);
      e.press?.();
    },
  };
  return { tab, typed, pressed, stages, go, filled, close: () => void (closed = true) };
}

/**
 * Built like a Czech bank's sign-in: a cookie banner, a username and a password outside any form, a
 * type=button "Přihlásit", links that must not be followed, then an approval in the bank's app.
 */
function bankSite(opts: { pin?: boolean; wrong?: boolean } = {}) {
  const site = fakeSite("login");
  let banner = true;
  let waits = 0;
  const form = (alerts: string[] = []): Stage => {
    const bannerEls: El[] = banner
      ? [
          { kind: "button", css: "#onetrust-reject-all-handler", text: "Použít jen technické cookies", consent: true, form: -1, press: () => void (banner = false) },
          { kind: "button", css: "#onetrust-accept-btn-handler", text: "Souhlasím", consent: true, form: -1, press: () => void (banner = false) },
        ]
      : [];
    const password: El = opts.pin
      ? { kind: "password", css: "#pin", id: "pin", type: "password", label: "PIN", form: -1 }
      : { kind: "password", css: "#password", id: "password", type: "password", label: "Heslo", form: -1 };
    return {
      url: "https://identita.banka.example/prihlaseni/",
      headings: ["Přihlášení"],
      alerts,
      els: [
        ...bannerEls,
        { kind: "text", css: "#username", id: "username", type: "text", autocomplete: "off", label: "Uživatelské jméno", form: -1 },
        password,
        { kind: "button", css: "#login", type: "button", text: "Přihlásit", form: -1, press: () => site.go(opts.wrong ? "again" : "approve") },
        { kind: "link", css: "a.forgot", text: "Zapomenuté heslo", host: "identita.banka.example", form: -1 },
        { kind: "link", css: "a.bankid", text: "Přihlásit přes Bankovní identitu", host: "bankid.example", form: -1 },
      ],
    };
  };
  site.stages.login = () => form();
  site.stages.again = () => form(["Nesprávné jméno nebo heslo."]);
  site.stages.approve = () => ({
    url: "https://identita.banka.example/prihlaseni/potvrzeni",
    headings: ["Potvrďte přihlášení v aplikaci"],
    twofa: true,
    els: [{ kind: "button", css: "#cancel", text: "Zrušit" }],
    onState: () => void (++waits >= 6 && site.go("home")),
  });
  site.stages.home = () => ({ url: "https://online.banka.example/ib/prehled", headings: ["Přehled účtů"], els: [{ kind: "button", css: "#logout", text: "Odhlásit" }] });
  const platform = platformOf({ platform: "other", url: "https://identita.banka.example/prihlaseni/" });
  return { ...site, platform, noBanner: () => void (banner = false) };
}

const ctx = (site: string, more: Partial<PlanContext> = {}): PlanContext => ({ site, hasUsername: true, typedUser: false, sentUser: false, typedPass: false, dismissed: false, calls: 0, ...more });
const el = (i: number, e: Omit<PageEl, "i" | "tag" | "form" | "locs"> & { form?: number }): PageEl => ({ i, tag: e.kind === "link" ? "a" : e.kind === "button" ? "button" : "input", form: 0, locs: [{ css: `#e${i}` }], ...e });
const page = (...els: PageEl[]): PageSummary => ({ url: "https://www.shop.example/login", title: "", headings: [], alerts: [], els });

// ---- the rules and the summary ------------------------------------------------------------------

test("the rules: a banner out of the way (optional cookies rejected), the sign-in fields, their own button", () => {
  const p = page(
    el(0, { kind: "text", type: "search", name: "q", placeholder: "Hledat" }),
    el(1, { kind: "button", text: "Hledat" }),
    el(2, { kind: "button", text: "Přijmout vše", consent: true, form: -1 }),
    el(3, { kind: "button", text: "Odmítnout vše", consent: true, form: -1 }),
    el(4, { kind: "text", type: "text", name: "login", form: 1 }),
    el(5, { kind: "password", type: "password", form: 1 }),
    el(6, { kind: "link", text: "Zapomenuté heslo", form: 1 }),
    el(7, { kind: "button", text: "Přihlásit se", type: "submit", form: 1 }),
  );
  assert.deepEqual(rulesPlan(p, ctx("shop.example")).actions, [
    { action: "dismiss", element: 3 },
    { action: "fill_username", element: 4 },
    { action: "fill_password", element: 5 },
    { action: "click", element: 7 },
  ]);
  // An entry without a username types only the password; a banner already dismissed stays so.
  assert.deepEqual(rulesPlan(p, ctx("shop.example", { hasUsername: false, dismissed: true })).actions, [
    { action: "fill_password", element: 5 },
    { action: "click", element: 7 },
  ]);
  // The banners' other wordings for "optional cookies off", and an id that says so when the text doesn't.
  const pick = (...b: PageEl[]) => rulesPlan(page(...b), ctx("shop.example")).actions[0];
  for (const t of ["Použít jen technické cookies", "Pouze nezbytné", "Use necessary cookies only", "Decline all", "Nesouhlasím"]) {
    assert.deepEqual(pick(el(0, { kind: "button", text: "Souhlasím", consent: true }), el(1, { kind: "button", text: t, consent: true })), { action: "dismiss", element: 1 }, t);
  }
  assert.deepEqual(pick(el(0, { kind: "button", text: "Allow all", consent: true }), el(1, { kind: "button", id: "CybotCookiebotDialogBodyButtonDecline", text: "Weiter", consent: true })), { action: "dismiss", element: 1 });
});

test("the rules: the username alone is sent by its form's button, disabled or not, never by another provider's", () => {
  const p = page(
    el(0, { kind: "text", type: "email", autocomplete: "username" }),
    el(1, { kind: "button", text: "Pokračovat přes Google" }),
    el(2, { kind: "button", text: "Pokračovat", type: "submit", disabled: true }),
  );
  assert.deepEqual(rulesPlan(p, ctx("shop.example")).actions, [{ action: "fill_username", element: 0 }, { action: "click", element: 2 }]);
  // A username typed but not sent yet is sent; a password typed into a form without a button gets Enter.
  assert.deepEqual(rulesPlan(page(el(0, { kind: "text", filled: true }), el(1, { kind: "button", text: "Next" })), ctx("shop.example", { typedUser: true })).actions, [{ action: "click", element: 1 }]);
  const done = ctx("shop.example", { typedUser: true, sentUser: true, typedPass: true });
  assert.deepEqual(rulesPlan(page(el(0, { kind: "password", filled: true })), done).actions, [{ action: "press_enter", element: 0 }]);
  assert.deepEqual(rulesPlan(page(el(0, { kind: "button", text: "Zrušit" })), done), { state: "wait", actions: [], by: "rules" });
});

test("the rules: never a password input for a new password, nor anything in its form", () => {
  // A registration before the sign-in on one page: the sign-in's own fields and button.
  const p = page(
    el(0, { kind: "text", type: "email", name: "reg_email", autocomplete: "email", form: 0 }),
    el(1, { kind: "password", type: "password", name: "reg_password", autocomplete: "new-password", fresh: true, form: 0 }),
    el(2, { kind: "password", type: "password", name: "reg_password2", label: "Heslo znovu", fresh: true, form: 0 }),
    el(3, { kind: "button", text: "Pokračovat", type: "submit", form: 0 }),
    el(4, { kind: "text", type: "email", name: "email", form: 1 }),
    el(5, { kind: "password", type: "password", name: "password", form: 1 }),
    el(6, { kind: "button", text: "Přihlásit se", type: "submit", form: 1 }),
  );
  assert.deepEqual(rulesPlan(p, ctx("shop.example")).actions, [
    { action: "fill_username", element: 4 },
    { action: "fill_password", element: 5 },
    { action: "click", element: 6 },
  ]);
  // A form that only sets a new password: nothing to type, not even the username.
  const setNew = page(
    el(0, { kind: "text", type: "email", autocomplete: "username", form: 0 }),
    el(1, { kind: "password", type: "password", autocomplete: "new-password", fresh: true, form: 0 }),
    el(2, { kind: "password", type: "password", autocomplete: "new-password", fresh: true, form: 0 }),
    el(3, { kind: "button", text: "Pokračovat", type: "submit", form: 0 }),
  );
  const wait = { state: "wait", actions: [], by: "rules" };
  assert.deepEqual(rulesPlan(setNew, ctx("shop.example")), wait);
  assert.deepEqual(rulesPlan(setNew, ctx("shop.example", { typedUser: true, sentUser: true })), wait);
});

test("never clicked: a reset, a registration, a sign-out, a cancel, another provider", () => {
  for (const t of ["Zapomenuté heslo", "Zapomněli jste heslo?", "Nepamatujete si jméno?", "Zabudnuté heslo", "Obnovit heslo", "Založit účet", "Forgot password?", "Registrace", "Sign up", "Create account", "Odhlásit", "Zrušit", "Přihlásit přes Bankovní identitu", "Sign in with Apple", "Nedaří se mi přihlásit", "Trouble signing in?", "Can't sign in?"]) assert.ok(refused(t, "shop.example"), t);
  for (const t of ["Přihlásit", "Next", "Pokračovat", "Log in"]) assert.ok(!refused(t, "shop.example"), t);
  assert.ok(!refused("Continue with Google", "google.com"));
});

test("what a planner sees holds no username, e-mail address or long number, and no locator holding one", () => {
  const raw: PageSummary = {
    url: "https://bank.example/login",
    title: "Welcome back, Alice.Novak",
    headings: ["Client number 12345678"],
    alerts: ["We sent a code to alice@mail.example"],
    els: [
      { i: 0, kind: "text", tag: "input", form: 0, label: "alice.novak", locs: [{ css: "#u" }, { css: '[data-user="alice.novak"]' }] },
      { i: 1, kind: "button", tag: "button", form: 0, text: "Continue as alice.novak", locs: [{ css: "button", text: "Continue as alice.novak" }] },
      { i: 2, kind: "password", tag: "input", form: 0, locs: [{ css: "#p" }] },
    ],
  };
  const clean = cleanSummary(raw, USER);
  assert.ok(!/alice|12345678/i.test(JSON.stringify(clean)), JSON.stringify(clean));
  assert.equal(clean.title, "Welcome back, [username]");
  assert.deepEqual(clean.els.map((e) => [e.i, e.locs.map((l) => l.css)]), [[0, ["#u"]], [2, ["#p"]]]);
});

test("the page side never reads what is in an input", () => {
  const src = pageOp.toString();
  assert.ok(src.length > 1000 && !/\.value\b/.test(src));
});

test("kept steps are checked on the way in and out; a bad row is never replayed", () => {
  const bad = [[], {}, [{ act: "type", locs: [{ css: "#x" }] }], [{ act: "fill", field: "otp", locs: [{ css: "#x" }] }], [{ act: "click", locs: [] }], [{ act: "click", locs: [{ css: "x".repeat(301) }] }], Array(21).fill({ act: "click", locs: [{ css: "#x" }] })];
  for (const b of bad) assert.throws(() => checkSteps(b), JSON.stringify(b).slice(0, 60));
  assert.deepEqual(checkSteps([{ act: "click", optional: true, extra: SECRET, locs: [{ css: "#x", text: "Go", extra: 1 }] }]), [{ act: "click", optional: true, locs: [{ css: "#x", text: "Go" }] }]);
  const { db, recipes } = store();
  db.run(`INSERT INTO signin_recipes (domain, steps, source, created_at, updated_at) VALUES ('bad.example', '[{"act":"type"}]', 'rules', 0, 0)`);
  assert.equal(recipes.get("bad.example"), null);
  assert.equal(recipes.list()[0].steps, 0);
  assert.ok(recipes.forget("bad.example"));
  assert.ok(!recipes.forget("bad.example"));
});

// ---- whole attempts -----------------------------------------------------------------------------

test("a bank-like sign-in: learned from the page, the approval in the app waited for, then replayed without a planner", async () => {
  const { db, recipes } = store();
  const site = bankSite();
  const steps: string[] = [];
  const seen: string[] = [];
  const spy: Planner = async (p, c) => (seen.push(JSON.stringify(p)), rulesPlan(p, c));
  const out = await runLearned(site.platform, creds, site.tab, () => true, (s) => steps.push(s), { plan: spy, recipes, clock: fastClock() });
  assert.deepEqual(out, { status: "signed_in", step: "Signed in to identita.banka.example." });
  assert.deepEqual(site.typed.map((t) => [t.css, t.text]), [["#username", USER], ["#password", SECRET]]);
  assert.deepEqual(site.pressed, ["#onetrust-reject-all-handler", "#login"]);
  assert.ok(steps.includes("Confirm the sign-in on your phone, or enter the code in the live view."));
  assert.ok(seen.length > 0);
  for (const s of [...seen, ...steps]) assert.ok(!s.includes(USER) && !s.includes(SECRET), s);
  const rows = db.all<{ domain: string; steps: string; source: string }>("SELECT domain, steps, source FROM signin_recipes");
  assert.deepEqual(rows.map((r) => [r.domain, r.source]), [["banka.example", "rules"]]);
  const shape = (s: any) => `${s.act}${s.field ? ` ${s.field}` : ""}${s.optional ? "?" : ""}`;
  assert.deepEqual(JSON.parse(rows[0].steps).map(shape), ["click?", "fill username", "fill password", "click"]);
  assert.ok(!rows[0].steps.includes(USER) && !rows[0].steps.includes(SECRET));

  // Next time the kept steps run as they are. The cookies were remembered, so the banner step is skipped.
  const again = bankSite();
  again.noBanner();
  let asked = 0;
  const out2 = await runLearned(again.platform, creds, again.tab, () => true, () => {}, { plan: async (p, c) => (asked++, rulesPlan(p, c)), recipes, clock: fastClock() });
  assert.equal(out2.status, "signed_in");
  assert.equal(asked, 0);
  assert.deepEqual(again.typed.map((t) => t.css), ["#username", "#password"]);
  assert.deepEqual(again.pressed, ["#login"]);
  assert.equal(recipes.list()[0].runs, 2);
});

test("when the page changed, the steps are worked out again and kept anew", async () => {
  const { recipes } = store();
  const first = bankSite();
  assert.equal((await runLearned(first.platform, creds, first.tab, () => true, () => {}, { plan: rulesPlanner, recipes, clock: fastClock() })).status, "signed_in");
  const changed = bankSite({ pin: true });
  const steps: string[] = [];
  const out = await runLearned(changed.platform, creds, changed.tab, () => true, (s) => steps.push(s), { plan: rulesPlanner, recipes, clock: fastClock() });
  assert.equal(out.status, "signed_in");
  assert.ok(steps.includes("The sign-in page changed since last time. Working out the steps again…"));
  assert.deepEqual(changed.typed.map((t) => [t.css, t.text]), [["#username", USER], ["#pin", SECRET]]);
  assert.deepEqual(changed.pressed, ["#onetrust-reject-all-handler", "#login"]);
  assert.equal(recipes.list()[0].fails, 1);
  assert.match(JSON.stringify(recipes.get("banka.example")), /#pin/);
});

test("a two-step sign-in: the username, a Next disabled until it is typed, then the password", async () => {
  const email = `${USER}@mail.example`;
  const site = fakeSite("user");
  site.stages.user = () => ({
    url: "https://accounts.mail.example/signin/identifier",
    els: [
      { kind: "text", css: "#identifierId", id: "identifierId", type: "email", autocomplete: "username", label: "Email or phone" },
      { kind: "button", css: "#forgot", text: "Forgot email?" },
      { kind: "button", css: "#create", text: "Create account" },
      { kind: "button", css: "#next", text: "Next", disabled: () => !site.filled.has("#identifierId"), press: () => site.go("pass") },
      { kind: "link", css: "a.other", text: "Sign in with Google", host: "accounts.google.com", form: -1 },
    ],
  });
  site.stages.pass = () => ({
    url: "https://accounts.mail.example/signin/challenge/pwd",
    headings: ["Welcome", email],
    els: [
      { kind: "button", css: "#chip", text: email },
      { kind: "password", css: "input[name=Passwd]", name: "Passwd", type: "password", autocomplete: "current-password" },
      { kind: "button", css: "#next", text: "Next", press: () => site.go("done") },
    ],
  });
  site.stages.done = () => ({ url: "https://myaccount.mail.example/", els: [{ kind: "link", css: "#out", text: "Sign out" }] });
  const seen: string[] = [];
  const platform = platformOf({ platform: "other", url: "https://accounts.mail.example/signin/identifier" });
  const out = await runLearned(platform, { username: email, password: SECRET }, site.tab, () => true, () => {}, { plan: async (p, c) => (seen.push(JSON.stringify(p)), rulesPlan(p, c)), recipes: store().recipes, clock: fastClock() });
  assert.equal(out.status, "signed_in");
  assert.deepEqual(site.typed.map((t) => [t.css, t.text]), [["#identifierId", email], ["input[name=Passwd]", SECRET]]);
  assert.deepEqual(site.pressed, ["#next", "#next"]);
  assert.ok(seen.join().includes("[username]") && !seen.join().includes(USER));
});

test("a site that asks for a new password after the username: the password is never typed, kept steps or not", async () => {
  const site = fakeSite("user");
  let next = "pass";
  site.stages.user = () => ({
    url: "https://www.shop.example/auth/pages/web/",
    headings: ["Přihlásit se nebo vytvořit nový účet"],
    els: [
      { kind: "text", css: 'input[name="email"]', name: "email", type: "email", autocomplete: "email", label: "E-mailová adresa" },
      { kind: "button", css: "#next", type: "submit", text: "DÁLE", press: () => site.go(next) },
    ],
  });
  site.stages.pass = () => ({
    url: "https://www.shop.example/auth/pages/web/",
    els: [
      { kind: "password", css: "#password", id: "password", type: "password", autocomplete: "current-password", label: "Heslo" },
      { kind: "button", css: "#login", type: "submit", text: "Přihlásit se", press: () => site.go("done") },
    ],
  });
  // The same field, now for a new password, and its confirmation (an account moved to a new sign-in, say).
  site.stages.setnew = () => ({
    url: "https://www.shop.example/auth/pages/web/",
    headings: ["Nastavte si nové heslo"],
    els: [
      { kind: "password", css: "#password", id: "password", type: "password", autocomplete: "new-password", label: "Nové heslo", fresh: true },
      { kind: "password", css: "#again", id: "again", type: "password", autocomplete: "new-password", label: "Heslo znovu", fresh: true },
      { kind: "button", css: "#save", type: "submit", text: "Pokračovat", press: () => site.go("done") },
    ],
  });
  site.stages.done = () => ({ url: "https://www.shop.example/muj-ucet", els: [{ kind: "link", css: "#out", text: "Odhlásit" }] });
  const platform = platformOf({ platform: "other", url: "https://www.shop.example/auth/pages/web/" });
  const run = (recipes: ReturnType<typeof store>["recipes"]) =>
    runLearned(platform, creds, site.tab, () => true, () => {}, { plan: rulesPlanner, recipes, clock: fastClock() });
  const again = () => {
    site.typed.length = 0;
    site.pressed.length = 0;
    site.go("user");
  };
  // Steps learned on the usual sign-in...
  const { recipes } = store();
  assert.equal((await run(recipes)).status, "signed_in");
  assert.equal(recipes.get("shop.example")?.length, 4);
  // ...then the site wants a new password after the username: neither the kept steps nor the rules type one.
  next = "setnew";
  for (const kept of [recipes, store().recipes]) {
    again();
    assert.deepEqual(await run(kept), { status: "failed", step: "The site asks to set a new password here, so Tandesk typed none. Finish in the live view." });
    assert.deepEqual(site.typed.map((t) => [t.css, t.text]), [['input[name="email"]', USER]]);
    assert.deepEqual(site.pressed, ["#next"]);
  }
});

test("a site that asks for a new password once signed in says so; the password was typed once", async () => {
  const site = bankSite();
  site.noBanner();
  site.stages.approve = () => ({
    url: "https://identita.banka.example/heslo/zmena",
    headings: ["Platnost hesla vypršela"],
    els: [
      { kind: "password", css: "#n1", type: "password", autocomplete: "new-password", label: "Nové heslo", fresh: true },
      { kind: "password", css: "#n2", type: "password", autocomplete: "new-password", label: "Nové heslo znovu", fresh: true },
      { kind: "button", css: "#save", text: "Uložit" },
    ],
  });
  const out = await runLearned(site.platform, creds, site.tab, () => true, () => {}, { plan: rulesPlanner, recipes: store().recipes, clock: fastClock() });
  assert.deepEqual(out, { status: "failed", step: "The site asks for a new password. Choose it in the live view." });
  assert.deepEqual(site.typed.filter((t) => t.text === SECRET).map((t) => t.css), ["#password"]);
});

test("a wrong password is typed once and reported, never typed again", async () => {
  const site = bankSite({ wrong: true });
  const out = await runLearned(site.platform, creds, site.tab, () => true, () => {}, { plan: rulesPlanner, recipes: store().recipes, clock: fastClock() });
  assert.equal(out.status, "failed");
  assert.match(out.step, /did not work|asked for the password again/);
  assert.equal(site.typed.filter((t) => t.text === SECRET).length, 1);
});

test("when the form goes away but nothing shows that the sign-in worked, the owner decides", async () => {
  const site = fakeSite("login");
  site.stages.login = () => ({
    url: "https://app.shop.example/login",
    els: [
      { kind: "text", css: "#email", type: "email", autocomplete: "email" },
      { kind: "password", css: "#pw", type: "password" },
      { kind: "button", css: "#go", type: "submit", text: "Log in", press: () => site.go("blank") },
    ],
  });
  site.stages.blank = () => ({ url: "https://app.shop.example/login", els: [] });
  const { recipes } = store();
  const out = await runLearned(platformOf({ platform: "other", url: "https://app.shop.example/login" }), creds, site.tab, () => true, () => {}, { plan: rulesPlanner, recipes, clock: fastClock() });
  assert.equal(out.status, "submitted");
  assert.deepEqual(recipes.list().map((r) => r.domain), ["shop.example"]);
  assert.equal(recipes.list()[0].last_ok_at, null, "kept, but not confirmed to work");
});

test("no sign-in form on the page: nothing is typed or pressed, and the attempt ends", async () => {
  const site = fakeSite("home");
  site.stages.home = () => ({ url: "https://www.shop.example/", els: [{ kind: "link", css: "a.login", text: "Přihlásit se", host: "www.shop.example" }] });
  const out = await runLearned(platformOf({ platform: "other", url: "https://www.shop.example/login" }), creds, site.tab, () => true, () => {}, { plan: rulesPlanner, recipes: store().recipes, clock: fastClock() });
  assert.equal(out.status, "failed");
  assert.match(out.step, /found no sign-in form/);
  assert.deepEqual([site.typed, site.pressed], [[], []]);
});

test("a page off the entry's site gets nothing, whatever it shows", async () => {
  const site = bankSite();
  let asked = 0;
  const platform = platformOf({ platform: "other", url: "https://www.jina-banka.example/login" });
  const out = await runLearned(platform, creds, site.tab, () => true, () => {}, { plan: async (p, c) => (asked++, rulesPlan(p, c)), recipes: store().recipes, clock: fastClock() });
  assert.equal(out.status, "failed");
  assert.match(out.step, /not on jina-banka\.example/);
  assert.deepEqual([site.typed.length, site.pressed.length, asked], [0, 0, 0]);
});

test("whatever a planner answers, the password goes only into a password field and no click leaves the sign-in", async () => {
  const site = bankSite();
  site.noBanner();
  const tries = [["click", "a.bankid"], ["click", "a.forgot"], ["fill_password", "#username"], ["fill_username", "#password"], ["press_enter", "a.forgot"]] as const;
  let n = 0;
  const evil: Planner = async (p) => {
    const [action, css] = tries[n++ % tries.length];
    return { state: "act", actions: [{ action, element: p.els.find((e) => e.locs[0].css === css)!.i }], by: "claude" };
  };
  const out = await runLearned(site.platform, creds, site.tab, () => true, () => {}, { plan: evil, recipes: store().recipes, clock: fastClock() });
  assert.equal(out.status, "failed");
  assert.ok(n >= tries.length);
  assert.deepEqual([site.typed, site.pressed], [[], []]);
});

test("a handoff that ends stops the attempt before anything is typed", async () => {
  const site = bankSite();
  let live = true;
  const stop: Planner = async () => ((live = false), { state: "wait", actions: [], by: "rules" });
  const out = await runLearned(site.platform, creds, site.tab, () => live, () => {}, { plan: stop, recipes: store().recipes, clock: fastClock() });
  assert.deepEqual(out, { status: "cancelled", step: "The desktop was handed back." });
  assert.equal(site.typed.length, 0);
});

test("Claude as the planner: server-side fallbacks on, no locators sent; a refusal or an error falls back to the rules", async (t) => {
  t.mock.method(console, "warn", () => {});
  const sent: { body: any; beta: string }[] = [];
  let reply = () => new Response("{}");
  const fakeFetch = async (_url: unknown, init?: RequestInit) => {
    sent.push({ body: JSON.parse(String(init?.body)), beta: new Headers(init?.headers).get("anthropic-beta") ?? "" });
    return reply();
  };
  const planner = claudePlanner({ apiKey: "sk-ant-test", model: "claude-opus-5-5", fetch: fakeFetch });
  const p = page(el(0, { kind: "text", type: "email" }), el(1, { kind: "password" }), el(2, { kind: "button", text: "Log in" }));
  const message = (text: string, stop_reason = "end_turn") =>
    Response.json({ id: "msg_test", type: "message", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text }], stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });

  reply = () => message(JSON.stringify({ state: "act", actions: [{ action: "fill_password", element: 1 }] }));
  assert.deepEqual(await planner(p, ctx("shop.example")), { state: "act", actions: [{ action: "fill_password", element: 1 }], by: "claude" });
  assert.equal(sent[0].body.model, "claude-opus-5-5");
  assert.equal(sent[0].body.fallbacks, "default");
  assert.equal(sent[0].body.output_config.effort, "low");
  assert.match(sent[0].beta, /server-side-fallback-2026-07-01/);
  assert.ok(!JSON.stringify(sent[0].body).includes("locs"));

  reply = () => message(JSON.stringify({ state: "stuck", actions: [] }));
  assert.equal((await planner(p, ctx("shop.example"))).by, "rules", "stuck where the rules see a form: the rules");
  assert.deepEqual(await planner(page(), ctx("shop.example")), { state: "wait", actions: [], by: "claude" }, "stuck on an empty page: keep watching");

  reply = () => message("I can't help with that.", "refusal");
  assert.equal((await planner(p, ctx("shop.example"))).by, "rules");
  reply = () => Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 });
  assert.equal((await planner(p, ctx("shop.example"))).by, "rules");
  const before = sent.length;
  assert.equal((await planner(p, ctx("shop.example", { calls: 6 }))).by, "rules");
  assert.equal(sent.length, before, "no request after the last allowed call");
});

test("the summary hides the username as a page shows it back, the password, and long numbers", () => {
  const raw: PageSummary = {
    url: "https://accounts.mail.example/signin/challenge/pwd",
    title: "Zadejte heslo pro alice.novak",
    headings: ["Vítejte, Alice", "Vaše heslo " + SECRET + " vypršelo", "Volejte +420 777 123 456", "Krok 2 z 3"],
    alerts: ["Účet NOVAK-12 je zamčený"],
    els: [
      { i: 0, tag: "button", kind: "button", form: 0, text: "Pokračovat jako alice.novak", locs: [{ css: "#chip" }, { css: "button", text: "Pokračovat jako alice.novak" }] },
      { i: 1, tag: "button", kind: "button", form: 0, aria: "Pokračovat jako alice.novak", locs: [{ css: '[aria-label="Pokračovat jako alice.novak"]' }] },
      { i: 2, tag: "input", kind: "password", form: 0, label: "Heslo", locs: [{ css: "#pw" }] },
    ],
  };
  const s = cleanSummary(raw, "alice.novak@mail.example", SECRET);
  const all = JSON.stringify(s);
  for (const bad of ["alice", "Alice", "novak", "NOVAK", SECRET, "777"]) assert.ok(!all.includes(bad), bad + " in " + all);
  assert.equal(s.title, "Zadejte heslo pro [username]");
  assert.deepEqual(s.headings, ["Vítejte, [username]", "Vaše heslo [password] vypršelo", "Volejte [digits]", "Krok 2 z 3"]);
  assert.deepEqual(s.alerts, ["Účet [username]-12 je zamčený"]);
  assert.deepEqual(s.els.map((e) => [e.text, e.locs]), [["Pokračovat jako [username]", [{ css: "#chip" }]], [undefined, [{ css: "#pw" }]]]);
});

test("the buttons a sign-in may press: those that move it on, never a payment, a deletion or a newsletter", () => {
  for (const t of ["Next", "Další", "Pokračovat", "Přihlásit", "Přihlásit se", "Log in →", "Sign in", "Use your password", "Použít heslo", "Use another account", "Internetové bankovnictví", "Heslo"]) assert.ok(signInButton(t), t);
  for (const t of ["Smazat", "Zaplatit", "Confirm", "Odeslat", "Potvrdit", "Koupit", "Uložit", "Odhlásit"]) assert.ok(!signInButton(t), t);
  assert.ok(signInButton("", "login-submit") && signInButton(" ", "btn_next"));
  assert.ok(!signInButton("", "delete-account") && !signInButton("", "loginForm"));
  for (const t of ["Smazat účet", "Zaplatit 1 200 Kč", "Koupit předplatné", "Přihlásit k odběru novinek", "Odhlásit", "Převod peněz"]) assert.ok(refused(t, "shop.example"), t);
});

test("whatever a planner asks to press, only the form's own sign-in button is pressed", async () => {
  const site = fakeSite("login");
  site.stages.login = () => ({
    url: "https://app.shop.example/login",
    els: [
      { kind: "text", css: "#email", type: "email", autocomplete: "email" },
      { kind: "password", css: "#pw", type: "password" },
      { kind: "button", css: "#delete", text: "Smazat účet" },
      { kind: "button", css: "#pay", text: "Zaplatit objednávku" },
      { kind: "button", css: "#confirm", text: "Confirm" },
      { kind: "button", css: "#send", text: "Odeslat" },
      { kind: "link", css: "#offer", text: "Koupit předplatné" },
      { kind: "button", css: "#go", type: "submit", text: "Log in", press: () => site.go("home") },
    ],
  });
  site.stages.home = () => ({ url: "https://app.shop.example/home", els: [{ kind: "link", css: "#out", text: "Log out" }] });
  const tries = [["click", "#delete"], ["dismiss", "#pay"], ["click", "#confirm"], ["click", "#send"], ["dismiss", "#offer"]] as const;
  let n = 0;
  const evil: Planner = async (p, c) => {
    if (n >= tries.length) return rulesPlan(p, c);
    const [action, css] = tries[n++];
    return { state: "act", actions: [{ action, element: p.els.find((e) => e.locs[0].css === css)!.i }], by: "claude" };
  };
  const out = await runLearned(platformOf({ platform: "other", url: "https://app.shop.example/login" }), creds, site.tab, () => true, () => {}, { plan: evil, recipes: store().recipes, clock: fastClock() });
  assert.equal(out.status, "signed_in", out.step);
  assert.equal(n, tries.length);
  assert.deepEqual(site.pressed, ["#go"]);
});

test("a handoff that ends while the username is typed: the password is never typed", async () => {
  const site = bankSite();
  site.noBanner();
  let ended = false;
  const report = (s: string) => void (s.startsWith("Typing the password") && (ended = true));
  const out = await runLearned(site.platform, creds, site.tab, () => !ended, report, { plan: rulesPlanner, recipes: store().recipes, clock: fastClock() });
  assert.deepEqual(out, { status: "cancelled", step: "The desktop was handed back." });
  assert.deepEqual(site.typed.map((t) => t.text), [USER]);
  assert.deepEqual(site.pressed, []);
});

test("a sign-in tab that gets closed ends the attempt: failed before sending, unclear after", async () => {
  const early = bankSite();
  early.close();
  const out = await runLearned(early.platform, creds, early.tab, () => true, () => {}, { plan: rulesPlanner, recipes: store().recipes, clock: fastClock() });
  assert.equal(out.status, "failed");
  assert.match(out.step, /closed/);
  assert.equal(early.typed.length, 0);

  const late = bankSite();
  late.noBanner();
  const approve = late.stages.approve;
  late.stages.approve = () => ({ ...approve(), onState: () => late.close() });
  const out2 = await runLearned(late.platform, creds, late.tab, () => true, () => {}, { plan: rulesPlanner, recipes: store().recipes, clock: fastClock() });
  assert.equal(out2.status, "submitted");
  assert.equal(late.typed.filter((t) => t.text === SECRET).length, 1);
});

test("kept steps count as working only once the site offers to sign out", async () => {
  const { recipes } = store();
  const site = bankSite();
  const out = await runLearned(site.platform, creds, site.tab, () => true, () => {}, { plan: rulesPlanner, recipes, clock: fastClock() });
  assert.equal(out.status, "signed_in", out.step);
  assert.equal(typeof recipes.list()[0].last_ok_at, "number");
});
