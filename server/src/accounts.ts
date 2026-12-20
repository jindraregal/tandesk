// Which account each service is used with, so the usual one is offered first and, where one account
// is used nearly always, tried before the owner is asked. Kept per service (a registrable domain):
// an HMAC of the account's identity (an e-mail mostly; keyed with the server's signing key, so the
// database alone doesn't give the address), the vault entry it was used through, how often and when.
// Never a username in the clear, never a password.
//
// Uses are counted from sign-ins from the vault that succeeded, and from picks in Google's account
// chooser (by the owner in the live view, by Claude's browser tools, or by Tandesk below), seen by a
// click listener on accounts.google.com while Tandesk is connected to the desktop's Chromium.
// Trying the usual account only clicks it in the chooser: it types nothing, and a chooser that then
// asks for a password, a code or a captcha goes to the owner as before.
import { createHmac } from "node:crypto";
import type { BrowserContext, Page } from "playwright-core";
import type { Db } from "./db.ts";
import { siteOf } from "./vault.ts";

export const CHOOSER_HOST = "accounts.google.com";
const PROVIDER = "google.com";
const TAG = "tandesk:account-pick";
/** An account counts as the usual one with at least this many uses and this share of the service's. */
export const USUAL_MIN = 3;
export const USUAL_SHARE = 0.75;
const PICK_WAIT_MS = 15_000;

/**
 * In the top page of accounts.google.com only: report the account a click in its chooser picked.
 * Leaves nothing on the page; anywhere else it does nothing.
 */
export const PICK_SCRIPT = `(() => {
  if (location.hostname !== "${CHOOSER_HOST}" || window.top !== window) return;
  document.addEventListener("click", (e) => {
    const tile = e.target instanceof Element ? e.target.closest("[data-identifier]") : null;
    const id = tile && tile.getAttribute("data-identifier");
    if (id) console.debug("${TAG}", id, location.href);
  }, true);
})()`;

const hostOf = (url: string) => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? u.hostname : "";
  } catch {
    return "";
  }
};

/**
 * Whose sign-in a page is for. On Google's sign-in pages it is the site the OAuth flow returns to
 * (redirect_uri, continue or origin, however deeply encoded), else Google itself; elsewhere the
 * page's own site.
 */
export function serviceOf(url: string): string {
  const host = hostOf(url);
  if (!host) return "";
  if (host !== CHOOSER_HOST) return siteOf(host);
  let s = url;
  for (let i = 0; i < 4; i++) {
    try {
      const next = decodeURIComponent(s);
      if (next === s) break;
      s = next;
    } catch {
      break;
    }
  }
  for (const m of s.matchAll(/[?&#](?:redirect_uri|continue|origin)=https:\/\/([a-z0-9.-]+)/gi)) {
    const site = siteOf(m[1]);
    if (site !== PROVIDER && site !== "googleapis.com") return site;
  }
  return PROVIDER;
}

export type Usual = { identity: string; uses: number; total: number; usual: boolean };

export function createAccounts(db: Db, key: string) {
  const now = () => Date.now();
  db.raw.exec(`
CREATE TABLE IF NOT EXISTS account_uses (
  service TEXT NOT NULL,
  account TEXT NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL,
  PRIMARY KEY (service, account)
);
CREATE TABLE IF NOT EXISTS account_entries (
  entry TEXT PRIMARY KEY REFERENCES vault_entries (id) ON DELETE CASCADE,
  account TEXT NOT NULL
);`);

  /** An identity as stored: keyed HMAC of the trimmed, lower-case text. */
  const accountId = (identity: string) => createHmac("sha256", key).update(`tandesk-account:${identity.trim().toLowerCase()}`).digest("hex").slice(0, 32);

  function recordId(service: string, account: string, entry?: string) {
    if (!service || !account) return;
    db.run(
      "INSERT INTO account_uses (service, account, uses, last_used_at) VALUES (?, ?, 1, ?) ON CONFLICT (service, account) DO UPDATE SET uses = uses + 1, last_used_at = excluded.last_used_at",
      service, account, now(),
    );
    if (entry) db.run("INSERT OR REPLACE INTO account_entries (entry, account) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM vault_entries WHERE id = ?)", entry, account, entry);
  }
  const record = (service: string, identity: string, entry?: string) => identity.trim() && recordId(service, accountId(identity), entry);

  /** The vault entries already tied to an account. */
  const entriesOf = (account: string) => db.all<{ entry: string }>("SELECT entry FROM account_entries WHERE account = ?", account).map((r) => r.entry);

  type Row = { account: string; uses: number; last_used_at: number };
  const rowsFor = (service: string) => db.all<Row>("SELECT account, uses, last_used_at FROM account_uses WHERE service = ? ORDER BY uses DESC, last_used_at DESC", service);

  /**
   * Of the identities a page lists, the one used most for the first of `services` that has any uses,
   * and whether it is the usual one there (USUAL_MIN uses and USUAL_SHARE of all). Null if none was used.
   */
  function usual(services: string[], listed: string[]): Usual | null {
    const ids = new Map(listed.map((l) => [accountId(l), l]));
    for (const service of services) {
      const rows = rowsFor(service);
      if (!rows.length) continue;
      const total = rows.reduce((n, r) => n + r.uses, 0);
      const top = rows.find((r) => ids.has(r.account));
      if (!top) return null;
      return { identity: ids.get(top.account)!, uses: top.uses, total, usual: top === rows[0] && top.uses >= USUAL_MIN && top.uses >= USUAL_SHARE * total };
    }
    return null;
  }

  /** Uses of each vault entry's account for the first of `services` that has any, by entry id. */
  function entryUses(services: string[]): Map<string, { uses: number; last: number }> {
    for (const service of services.filter(Boolean)) {
      const rows = db.all<{ entry: string; uses: number; last_used_at: number }>(
        "SELECT e.entry, u.uses, u.last_used_at FROM account_entries e JOIN account_uses u ON u.account = e.account WHERE u.service = ?",
        service,
      );
      if (rows.length) return new Map(rows.map((r) => [r.entry, { uses: r.uses, last: r.last_used_at }]));
    }
    return new Map();
  }

  /**
   * Count picks in Google's account chooser in this browser. A report is taken only from a page
   * that is, when it arrives, still on Google's sign-in host or on the site the pick was for, so
   * another site can at most count picks for itself. One pick reported twice (two connections'
   * listeners on one page) counts once.
   */
  function watch(context: BrowserContext, vm: string) {
    const seen = new Map<string, number>();
    context.on("console", (msg) => {
      if (msg.type() !== "debug") return;
      const [tag, identity, href] = msg.text().split(" ");
      if (tag !== TAG || !identity || !href || hostOf(href) !== CHOOSER_HOST || identity.length > 320) return;
      const service = serviceOf(href);
      const at = hostOf(msg.page()?.url() ?? "");
      if (at !== CHOOSER_HOST && (!at || siteOf(at) !== service)) return;
      const k = `${vm} ${identity.toLowerCase()} ${service}`;
      if (now() - (seen.get(k) ?? 0) < 3000) return;
      seen.set(k, now());
      record(service, identity);
    });
    context.addInitScript(PICK_SCRIPT).catch(() => {});
    // Pages already open got no init script: a chooser among them gets the listener now.
    for (const p of context.pages()) if (hostOf(p.url()) === CHOOSER_HOST) p.evaluate(PICK_SCRIPT).catch(() => {});
  }

  /**
   * If `page` is Google's account chooser and lists the account usually used for its service,
   * click it and watch up to 15 seconds: signed in once the tab leaves Google's sign-in host;
   * not when Google asks for a password, a code or a captcha, or keeps the tab. Nothing is typed.
   * "none" when there was nothing to try (`hint` then names the account used most, if any).
   */
  async function tryUsual(page: Page, opts: { waitMs?: number; tick?: number } = {}): Promise<
    { status: "none"; hint?: Usual } | { status: "signed_in" | "failed"; identity: string; service: string; step: string }
  > {
    const url = page.url();
    if (hostOf(url) !== CHOOSER_HOST) return { status: "none" };
    const tiles = page.locator("[data-identifier]").filter({ visible: true });
    const n = Math.min(await tiles.count().catch(() => 0), 10);
    const listed: string[] = [];
    for (let i = 0; i < n; i++) listed.push((await tiles.nth(i).getAttribute("data-identifier").catch(() => null)) ?? "");
    const service = serviceOf(url);
    const best = usual([...new Set([service, PROVIDER])], listed.filter(Boolean));
    if (!best?.usual) return { status: "none", hint: best ?? undefined };
    const at = listed.indexOf(best.identity);
    // The listener makes the click count as a use; without it (no init script yet) count it here.
    const before = rowsFor(service).reduce((s, r) => s + r.uses, 0);
    await page.evaluate(PICK_SCRIPT).catch(() => {});
    await tiles.nth(at).click({ timeout: 3000 });
    const done = (status: "signed_in" | "failed", step: string) => ({ status, identity: best.identity, service, step });
    const t0 = now();
    let counted = false;
    for (;;) {
      await new Promise((r) => setTimeout(r, opts.tick ?? 500));
      if (!counted && rowsFor(service).reduce((s, r) => s + r.uses, 0) > before) counted = true;
      const host = hostOf(page.url());
      if (host && host !== CHOOSER_HOST) {
        if (!counted) record(service, best.identity);
        return done("signed_in", `Picked ${best.identity}, the account usually used for ${service}, in Google's account chooser.`);
      }
      const blocked = await page.locator('input[type="password"], input[type="tel"], iframe[src*="recaptcha"]').filter({ visible: true }).count().catch(() => 0);
      if (blocked) return done("failed", `Picked ${best.identity} in Google's account chooser, but Google asks for a password, a code or a captcha.`);
      if (now() - t0 > (opts.waitMs ?? PICK_WAIT_MS)) return done("failed", `Picked ${best.identity} in Google's account chooser, but the sign-in didn't finish by itself.`);
    }
  }

  return { accountId, record, recordId, entriesOf, usual, entryUses, watch, tryUsual };
}

export type Accounts = ReturnType<typeof createAccounts>;
