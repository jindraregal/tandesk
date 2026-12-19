// Signing in from the vault: the owner's device opens one entry and sends its username and
// password here; this types them into the desktop's browser over CDP and forgets them. It works
// while the owner drives the desktop, in a handoff or after taking it over in the app. The model's
// screen and browser tools stay refused the whole time (a human is in control, and the desktop's
// screen is held), 2FA and captchas are left to the owner in the live view, and a signed-in session
// ends a handoff by itself. Built-in platforms follow the fixed steps below; any other site follows
// the steps learned for it (autologin.ts).
import type { Page } from "playwright-core";
import { createRecipes, Misplaced, playwrightLearnTab, rulesPlanner, runLearned, type Clock, type LearnTab, type Planner } from "./autologin.ts";
import { serviceOf, type Accounts } from "./accounts.ts";
import type { BrowserApi } from "./browser.ts";
import { UserError, type Core } from "./core.ts";
import { randomToken } from "./crypto.ts";
import type { Db } from "./db.ts";
import { fillFocused, type FillOutcome, type FillWhat } from "./fill.ts";
import { mayTypeOn, onLoginPage, platformOf, PLATFORMS, siteOf, siteOfEntry, sitesOf, startsOn, type EntryRow, type Platform, type SignInRow, type Vault } from "./vault.ts";

const TICK_MS = 700;
/** The password is dropped if the site has not asked for it by then. */
const PASSWORD_HOLD_MS = 90_000;
/** Then the attempt gives up watching for success (2FA, captchas). The owner keeps the desktop. */
const ATTEMPT_MS = 5 * 60_000;
/** A hard stop past the attempt's own limits, for a browser call that never comes back. */
const LIMIT_MS = ATTEMPT_MS + 60_000;
const MAX_PER_HANDOFF = 3;
/** Outside a handoff the owner may sign in to several sites, so the limit is per site and window. */
const MAX_PER_SITE = 3;
const SITE_WINDOW_MS = 15 * 60_000;

export const PASSWORD_FIELD = 'input[type="password"]';
export const USERNAME_FIELD = 'input[autocomplete~="username"], input[type="email"], input[name="identifier"], input[name="username"], input[name="email"], input[name="login"]';

/** What the sign-in needs from a browser tab. Kept small so the steps can be tested without one. */
export interface LoginTab {
  url(): string;
  visible(selector: string): Promise<boolean>;
  /** Type into the first visible match, but only if `guard(url)` still holds right before typing. */
  type(selector: string, text: string, guard: (url: string) => boolean): Promise<void>;
  /** Send the field's form: its submit button when there is one, else Enter. */
  submit(selector: string): Promise<void>;
  /** Pick this account in an account chooser (Google's), if one shows it. */
  pickAccount(username: string): Promise<boolean>;
  hasCookie(url: string, name: string): Promise<boolean>;
}

export type Outcome = { status: "signed_in" | "failed" | "cancelled"; step: string };

/** Whose sign-in it is: an open handoff, or the owner driving a desktop they took over in the app. */
export type SignInScope = { handoff: string } | { vm: string };

/**
 * The steps of one attempt. Types the username and the password at most once each, and only on the
 * platform's own https hosts; then only watches. `report` gets each step for the owner's screen.
 */
export async function runSteps(
  platform: Platform,
  creds: { username: string; password: string },
  tab: LoginTab,
  live: () => boolean,
  report: (step: string) => void,
  clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) },
): Promise<Outcome> {
  let secret: { username: string; password: string } | null = { ...creds };
  const t0 = clock.now();
  let seenLogin = false;
  let userTyped = false;
  let passTyped: { at: number; url: string } | null = null;
  const signedIn = async () => {
    const s = platform.signedIn;
    const url = tab.url();
    if ("cookie" in s) return tab.hasCookie(s.cookie.url, s.cookie.name);
    if ("leaves" in s) return seenLogin && url.startsWith("https://") && !mayTypeOn(platform, url);
    return !!passTyped && clock.now() - passTyped.at > 1500 && url !== passTyped.url && !(await tab.visible(PASSWORD_FIELD));
  };
  try {
    for (;;) {
      if (!live()) return { status: "cancelled", step: "The desktop was handed back." };
      const onLogin = mayTypeOn(platform, tab.url());
      if (onLogin) seenLogin = true;
      if (await signedIn()) return { status: "signed_in", step: `Signed in to ${platform.name}.` };
      if (clock.now() - t0 > ATTEMPT_MS) return { status: "failed", step: "Not signed in after 5 minutes. Finish in the live view, or try again." };
      if (secret && clock.now() - t0 > PASSWORD_HOLD_MS) {
        secret = null;
        report("The site never asked for the password, so Tandesk dropped it. Finish in the live view.");
      }
      if (secret && onLogin) {
        // Checked again right before the text goes in: the owner may have handed back meanwhile.
        const guard = (url: string) => live() && mayTypeOn(platform, url);
        if (!userTyped && secret.username && (await tab.visible(USERNAME_FIELD))) {
          // Username first, also when the password field is on the same form (sent with the password then).
          report("Typing the username…");
          await tab.type(USERNAME_FIELD, secret.username, guard);
          userTyped = true;
          if (!(await tab.visible(PASSWORD_FIELD))) await tab.submit(USERNAME_FIELD);
        } else if (await tab.visible(PASSWORD_FIELD)) {
          report("Typing the password…");
          const url = tab.url();
          await tab.type(PASSWORD_FIELD, secret.password, guard);
          secret = null;
          await tab.submit(PASSWORD_FIELD);
          passTyped = { at: clock.now(), url };
          report("Password sent. If the site asks for a code or a captcha, finish it in the live view.");
        } else if (!userTyped && secret.username && (await tab.pickAccount(secret.username))) {
          userTyped = true;
          report("Picked the account…");
        }
      }
      await clock.sleep(TICK_MS);
    }
  } catch {
    if (!live()) return { status: "cancelled", step: "The desktop was handed back." };
    // Never pass the browser's error on: it is about a page the password was meant for.
    return { status: "failed", step: "The browser stopped answering during sign-in. Finish in the live view, or try again." };
  } finally {
    secret = null;
  }
}

/** Words on a site's own continue / sign-in button (not "Continue with Google"). */
const SUBMIT_TEXT = /^(next|další|ďalej|continue|pokračovat|pokračovať|log ?in|sign ?in|přihlásit(?: se)?|prihlásiť(?: sa)?|submit|odeslat|weiter|anmelden)$/i;

/** A Playwright page as a LoginTab. Only the top frame is used. */
export function playwrightTab(page: Page): LoginTab {
  const first = (selector: string) => page.locator(selector).filter({ visible: true }).first();
  return {
    url: () => page.url(),
    visible: async (selector) => (await page.locator(selector).filter({ visible: true }).count()) > 0,
    async type(selector, text, guard) {
      const field = first(selector);
      await field.focus({ timeout: 5000 });
      await field.evaluate((el) => (el as HTMLInputElement).select?.());
      if (!guard(page.url())) throw new Error("left the sign-in page");
      await page.keyboard.insertText(text);
    },
    async submit(selector) {
      const field = first(selector);
      const mark = `s${Math.random().toString(36).slice(2)}`;
      const found = await field.evaluate((el, [mark, words]) => {
        const re = new RegExp(words, "i");
        const shown = (b: Element) => !!(b as HTMLElement).offsetParent;
        const label = (b: Element) => ((b as HTMLElement).innerText || (b as HTMLInputElement).value || "").trim();
        const form = el.closest("form");
        const inForm = form ? [...form.querySelectorAll('button, input[type="submit"], [role="button"]')].filter(shown) : [];
        const anywhere = [...document.querySelectorAll('button, input[type="submit"], [role="button"]')].filter(shown);
        const b = inForm.find((x) => re.test(label(x))) ?? inForm.find((x) => (x as HTMLButtonElement).type === "submit") ?? anywhere.find((x) => re.test(label(x)));
        if (!b) return false;
        b.setAttribute("data-tandesk-submit", mark);
        return true;
      }, [mark, SUBMIT_TEXT.source] as const);
      if (found) {
        const ok = await page.locator(`[data-tandesk-submit="${mark}"]`).click({ timeout: 3000 }).then(() => true, () => false);
        if (ok) return;
      }
      await field.focus({ timeout: 3000 }).catch(() => {});
      await page.keyboard.press("Enter");
    },
    async pickAccount(username) {
      const accounts = page.locator("[data-identifier]").filter({ visible: true });
      const n = Math.min(await accounts.count(), 10);
      for (let i = 0; i < n; i++) {
        if ((await accounts.nth(i).getAttribute("data-identifier"))?.toLowerCase() === username.toLowerCase()) {
          await accounts.nth(i).click({ timeout: 3000 });
          return true;
        }
      }
      return false;
    },
    hasCookie: async (url, name) => (await page.context().cookies(url)).some((c) => c.name === name && !!c.value),
  };
}

export function createSignIn(
  db: Db,
  core: Core,
  browser: BrowserApi,
  vault: Vault,
  makeTab: (page: Page) => LoginTab = playwrightTab,
  opts: { planner?: Planner; makeLearnTab?: (page: Page) => LearnTab; clock?: Clock; limitMs?: number; accounts?: Accounts } = {},
) {
  const running = new Set<string>();
  /** Each running attempt's way to stop it, and its run, which ends once the attempt is written down. */
  const stops = new Map<string, { stop: () => void; job: Promise<void> }>();
  /** Desktops where a field is being filled by hand (fill): one at a time, never during a sign-in. */
  const filling = new Set<string>();
  const recipes = createRecipes(db);
  const plan = opts.planner ?? rulesPlanner;
  const makeLearnTab = opts.makeLearnTab ?? playwrightLearnTab;
  const now = () => Date.now();
  // An attempt cut off by a restart of the server is over; its password went with the process.
  db.run("UPDATE signins SET status = 'failed', step = 'Tandesk restarted during the sign-in.', ended_at = ? WHERE status = 'running'", now());
  const get = (id: string) => db.get<SignInRow>("SELECT * FROM signins WHERE id = ?", id);

  /**
   * The desktop and handoff ("" in a takeover) of a sign-in while the owner drives it: a handoff
   * that is live, or a desktop still taken over. Null once they handed it back.
   */
  function driving(scope: SignInScope): { vm: string; handoff: string } | null {
    if ("handoff" in scope) {
      const h = core.getHandoff(scope.handoff);
      return h?.status === "active" && core.getVm(h.vm)?.controller === "human" ? { vm: h.vm, handoff: h.id } : null;
    }
    return core.getVm(scope.vm)?.controller === "human" ? { vm: scope.vm, handoff: "" } : null;
  }
  const live = (scope: SignInScope) => !!driving(scope);

  /**
   * Start one attempt. `username` and `password` are the plaintext the owner's device just opened;
   * they go to the browser and nowhere else: not the database, not the activity log, not errors.
   */
  function start(scope: SignInScope, entryId: string, username: unknown, password: unknown) {
    const at = driving(scope);
    if (!at) throw new UserError("handoff" in scope ? "Open the handoff first: sign-in works while you have the desktop." : "Take over the desktop first: sign-in works while you're driving.");
    const { vm, handoff } = at;
    const entry = vault.entry(entryId);
    if (!entry) throw new UserError("No such vault entry.");
    if (!entry.enabled) throw new UserError(`Sign-in to ${entry.label} is turned off in Settings.`);
    if (typeof password !== "string" || !password || password.length > 1024) throw new UserError("The vault entry did not open to a password.");
    if (typeof username !== "string" || username.length > 512) throw new UserError("The vault entry did not open to a username.");
    if (running.has(vm)) throw new UserError("A sign-in is already running on this desktop.");
    if (filling.has(vm)) throw new UserError("Tandesk is still filling in a field on this desktop. Try again in a moment.");
    if (handoff) {
      const tries = db.get<{ n: number }>("SELECT count(*) AS n FROM signins WHERE handoff = ?", handoff)!.n;
      if (tries >= MAX_PER_HANDOFF) throw new UserError(`${MAX_PER_HANDOFF} sign-in attempts in this handoff. Finish in the live view.`);
    } else {
      // Without a handoff, each site gets a few attempts at a time, so a wrong password isn't sent
      // until the site locks the account.
      const site = siteOfEntry(entry);
      const recent = db.all<{ entry: string | null }>("SELECT entry FROM signins WHERE handoff = '' AND started_at > ?", now() - SITE_WINDOW_MS);
      const tries = recent.filter((r) => {
        const e = r.entry ? vault.entry(r.entry) : undefined;
        return !!e && siteOfEntry(e) === site;
      }).length;
      if (tries >= MAX_PER_SITE) throw new UserError(`${MAX_PER_SITE} sign-in attempts on ${site} in the last ${SITE_WINDOW_MS / 60_000} minutes. Finish in the live view, or try again later.`);
    }
    const id = `sgn_${randomToken(9)}`;
    db.run(
      "INSERT INTO signins (id, vm, handoff, entry, label, status, step, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)",
      id, vm, handoff, entry.id, entry.label, "Opening the sign-in page…", now(),
    );
    core.log(vm, "you (vault)", "sign-in started", entry.label);
    running.add(vm);
    core.holdScreen(vm, true);
    const platform = platformOf(entry);
    const builtIn = !!PLATFORMS[entry.platform];
    const creds = { username, password };
    // Which account this is, as accounts.ts keeps it (an HMAC, not the name), counted if it signs in.
    const account = opts.accounts?.accountId(username) ?? "";
    let service = "";
    // Set when the attempt is over or cut off: from then on nothing more is typed or reported.
    let over = false;
    const isLive = () => !over && live(scope);
    const report = (step: string) => {
      if (over) return;
      db.run("UPDATE signins SET step = ? WHERE id = ?", step, id);
      core.changes.emit("change", "signins");
    };
    let stop = () => {};
    const stopped = new Promise<"stopped">((r) => (stop = () => r("stopped")));
    const job = (async () => {
      let outcome: { status: SignInRow["status"]; step: string };
      let opened = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const work = (async () => {
        // A Google sign-in started from a site's "Continue with Google" counts for that site too.
        service = serviceOf(await Promise.resolve().then(() => browser.peekUrl(vm)).catch(() => ""));
        const tab = await openTab(vm, platform, builtIn);
        opened = true;
        return builtIn
          ? await runSteps(platform, creds, makeTab(tab), isLive, report)
          : await runLearned(platform, creds, makeLearnTab(tab), isLive, report, { plan, recipes, clock: opts.clock });
      })();
      work.catch(() => {});
      const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), opts.limitMs ?? LIMIT_MS)));
      try {
        const done = await Promise.race([work, late, stopped]);
        if (done && done !== "stopped") outcome = done;
        else {
          over = true;
          outcome = done
            ? { status: "cancelled", step: "You stopped the sign-in. Finish in the live view, or try again." }
            : { status: "failed", step: "The sign-in took too long, so Tandesk stopped it. Finish in the live view." };
          // A browser call still hanging goes with the DevTools connection, so it can't type later.
          await browser.disconnect(vm).catch(() => {});
        }
      } catch {
        outcome = opened
          ? { status: "failed", step: "The browser stopped answering during sign-in. Finish in the live view, or try again." }
          : { status: "failed", step: "Could not open the sign-in page in the desktop's browser." };
      } finally {
        over = true;
        clearTimeout(timer);
      }
      creds.password = "";
      creds.username = "";
      await browser.clearPasswords(vm).catch(() => {});
      core.log(vm, "you (vault)", `sign-in ${outcome.status.replace("_", " ")}`, entry.label);
      if (outcome.status === "signed_in" && username) {
        const site = siteOfEntry(entry);
        opts.accounts?.recordId(site, account, entry.id);
        if (service && service !== site) opts.accounts?.recordId(service, account, entry.id);
      }
      running.delete(vm);
      core.holdScreen(vm, false);
      // A handoff ends before the attempt reads as done, so the owner's screen never sees it still
      // open. After a takeover the owner keeps driving.
      if (outcome.status === "signed_in" && handoff && live(scope)) core.finishHandoff(handoff, `Signed in to ${entry.label} from the vault.`, "you (vault)");
      db.run("UPDATE signins SET status = ?, step = ?, ended_at = ? WHERE id = ?", outcome.status, outcome.step, now(), id);
      core.changes.emit("change", "signins");
    })()
      .catch((e) => console.warn("[signin]", e?.name ?? "error"))
      .finally(() => stops.delete(id));
    stops.set(id, { stop, job });
    return get(id)!;
  }

  /**
   * Stop a running sign-in: nothing more is typed, its password is dropped, and the buttons are free
   * again. Resolves with the attempt once it is written down (or after a few seconds, still running).
   */
  async function cancel(id: string) {
    const row = get(id);
    if (row?.status !== "running") throw new UserError("This sign-in is already over.");
    const run = stops.get(id);
    if (!run) {
      // Not running in this process: nothing is left to stop, only the row to close.
      db.run("UPDATE signins SET status = 'cancelled', step = 'You stopped the sign-in.', ended_at = ? WHERE id = ? AND status = 'running'", now(), id);
      core.changes.emit("change", "signins");
      return get(id)!;
    }
    run.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([run.job, new Promise((r) => (timer = setTimeout(r, 5000)))]);
    clearTimeout(timer);
    return get(id)!;
  }

  /**
   * Type one sign-in's username, password or both where the owner's cursor is in the desktop's
   * browser, for "all" then press Enter (fill.ts): for pages the sign-in steps don't fit. Like a
   * sign-in it works only while the owner drives, and the plaintext goes to the browser and nowhere
   * else. The page must be on the sign-in's site, or on `confirmHost`, another host the owner
   * allowed for this one fill when asked.
   */
  async function fill(scope: SignInScope, entryId: string, what: unknown, username: unknown, password: unknown, confirmHost: unknown): Promise<FillOutcome> {
    const at = driving(scope);
    if (!at) throw new UserError("handoff" in scope ? "Open the handoff first: filling works while you have the desktop." : "Take over the desktop first: filling works while you're driving.");
    if (what !== "username" && what !== "password" && what !== "all") throw new UserError("Fill the username, the password or all.");
    const kind = what as FillWhat;
    const entry = vault.entry(entryId);
    if (!entry) throw new UserError("No such vault entry.");
    if (!entry.enabled) throw new UserError(`Sign-in to ${entry.label} is turned off in Settings.`);
    const creds = { username: "", password: "" };
    if (kind !== "password") {
      if (typeof username !== "string" || username.length > 512 || (kind === "username" && !username)) throw new UserError("The vault entry did not open to a username.");
      creds.username = username;
    }
    if (kind !== "username") {
      if (typeof password !== "string" || !password || password.length > 1024) throw new UserError("The vault entry did not open to a password.");
      creds.password = password;
    }
    const { vm } = at;
    if (running.has(vm)) throw new UserError("A sign-in is running on this desktop. Wait for it to finish.");
    if (filling.has(vm)) throw new UserError("Tandesk is still filling in the last one.");
    const platform = platformOf(entry);
    const other = typeof confirmHost === "string" ? confirmHost.toLowerCase() : "";
    const allowed = (url: string) => {
      if (mayTypeOn(platform, url)) return true;
      try {
        const u = new URL(url);
        return !!other && u.protocol === "https:" && u.hostname === other;
      } catch {
        return false;
      }
    };
    filling.add(vm);
    core.holdScreen(vm, true);
    try {
      const out = await fillFocused(await browser.visiblePage(vm), kind, creds, { allowed, live: () => live(scope) });
      if (out.status === "filled") core.log(vm, "you (vault)", `filled the ${out.filled.join(" and ")}${out.entered ? " and pressed Enter" : ""}`, entry.label);
      return out;
    } catch (e) {
      if (e instanceof UserError) throw e;
      throw new UserError(e instanceof Misplaced ? e.message : "The desktop's browser didn't answer. Try again, or type it in the live view.");
    } finally {
      creds.username = creds.password = "";
      // Handed back meanwhile: a password that went in must not wait there for the model.
      if (!live(scope)) await browser.clearPasswords(vm).catch(() => {});
      core.holdScreen(vm, false);
      filling.delete(vm);
    }
  }

  /**
   * The tab to sign in on. The one the owner sees is reused only when it shows the sign-in page
   * itself: for a built-in platform any page of its login hosts, for a learned site the saved page
   * (same host and path). It is reloaded first, so no script put there earlier is still running when
   * the password goes in. Any other page (another page of the site, a bank's payment form) is left
   * alone and the saved address opens in a new tab. Either way the page has loaded before it is read.
   */
  async function openTab(vm: string, platform: Platform, builtIn: boolean): Promise<Page> {
    const current = await browser.visiblePage(vm);
    const url = current.url();
    let tab: Page;
    if (builtIn ? startsOn(platform, url) : onLoginPage(platform, url)) {
      await current.reload({ waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
      tab = current;
    } else {
      tab = await browser.newTab(vm);
      await tab.goto(platform.loginUrl, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    }
    await tab.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
    return tab;
  }

  /**
   * The host the owner sees now, and first the entries for its site (registrable domain). Polled by
   * the app, so it only looks: it never starts Chromium or brings a tab to the front.
   */
  async function suggest(vm: string) {
    const url = await browser.peekUrl(vm);
    let host = "";
    try {
      const u = new URL(url);
      if (u.protocol === "https:" || u.protocol === "http:") host = u.hostname;
    } catch {}
    const site = host && siteOf(host);
    // The open page's sign-ins come first: those on its very host, then the rest of its site. Each
    // account is an entry of its own, so a site with two accounts offers both.
    const onHost = (e: EntryRow) => {
      try {
        const p = platformOf(e);
        return [...p.hosts, new URL(p.loginUrl).hostname].includes(host);
      } catch {
        return false;
      }
    };
    const entries = vault.entries().filter((e) => e.enabled).map((e) => {
      const match = !!site && sitesOf(e).has(site);
      return { id: e.id, label: e.label, platform: e.platform, url: e.url, site: siteOfEntry(e), updated_at: e.updated_at, match, exact: match && onHost(e) };
    });
    // Among equals, the account used most for this service comes first (for Google's pages, the site
    // the sign-in is for, else Google), then the one used last.
    const used = opts.accounts?.entryUses([serviceOf(url), site]) ?? new Map<string, { uses: number; last: number }>();
    const counted = entries.map((e) => ({ ...e, uses: used.get(e.id)?.uses ?? 0, last: used.get(e.id)?.last ?? 0 }));
    const rank = (e: { match: boolean; exact: boolean }) => Number(e.match) + Number(e.exact);
    return { host, entries: counted.sort((a, b) => rank(b) - rank(a) || b.uses - a.uses || b.last - a.last).map(({ last, ...e }) => e) };
  }

  return { start, cancel, fill, get, suggest, running: (vm: string) => running.has(vm), recipes: { list: recipes.list, forget: recipes.forget } };
}

export type SignIn = ReturnType<typeof createSignIn>;
