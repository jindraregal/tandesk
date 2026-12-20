// Capturing a sign-in. The owner taps Capture sign-in while driving a desktop (a handoff or a
// takeover), signs in to a site in the live view as usual, and taps Save sign-in (or Done). Tandesk
// watched the sign-in form in the desktop's browser and keeps what it saw: the site and its sign-in
// page, the username and password (sealed at once for the owner's approved devices, seal.ts, never
// stored or logged in the clear), and the steps (which fields, which button, as locators without
// values) as the site's learned sign-in, so the next one is a tap in the sign-in panel. A code the
// site asks for (2FA) is never kept, only that the site asks for one.
//
// The watching runs in an isolated world of each page (Chrome DevTools: Runtime.addBinding with an
// execution context name), so the page's own scripts can neither see the listener nor report to it.
// Only while the owner drives; the model's screen and browser tools are refused all that time anyway.
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { checkSteps, createRecipes, type Locator, type Step } from "./autologin.ts";
import type { Accounts } from "./accounts.ts";
import type { BrowserApi } from "./browser.ts";
import { UserError, type Core } from "./core.ts";
import { randomToken } from "./crypto.ts";
import type { Db } from "./db.ts";
import { seal } from "./seal.ts";
import { PLATFORMS, siteOf, siteOfEntry, type Vault } from "./vault.ts";

/** A capture nobody saves ends by itself: its password goes with it. */
const CAPTURE_MS = 15 * 60_000;
const MAX_HITS = 200;
const MAX_REPORT = 20_000;

export type Field = { v: string; locs: Locator[] };
export type How = { act: "click" | "enter"; locs: Locator[]; text?: string };
/** One report from a page: what its sign-in form held when something moved it on. */
export type Hit = { at: number; url: string; user?: Field; pass?: Field; otp: boolean; fresh: boolean; how?: How };
export type Settled = {
  platform: string;
  url: string | null;
  site: string;
  host: string;
  label: string;
  username: string;
  password: string;
  steps: Step[] | null;
  twofa: boolean;
};

const PAGE = {
  clickable: 'button, a[href], input[type="submit"], input[type="button"], input[type="image"], [role="button"], [role="link"]',
  otp: "^(otp|codes?|k[oó]d[uy]?|pin|sms|token|totp|mfa|2fa|otc|passcode|verification|verify|ověření|ověřovací|overeni|overovaci)$",
  notOtp: "^(zip|post|psč|psc|promo|coupon|discount|voucher|gift|qty|quantity|amount|count|search|hledat|year|rok|month|day|den|age)",
  fresh: "^(new|nov[áéýoe]|confirm|potvr|zopak|repeat|retype|again|znovu|znova|neu|wiederhol|bestätig)",
  user: "user|login|mail|ident|account|uziv|uživ|jmeno|jméno|nick|klient|client|customer",
};

/**
 * Runs in an isolated world of a page. Listens (capture phase) for what sends a sign-in form on: a
 * click on a button or link, Enter in a field, a form's submit; and for a field's change. Each time
 * it reports the form's username and password values with locators of the fields (no values in
 * them), whether a code field is filled (never its value), and what was clicked.
 */
export function watchPage(arg: { bind: string; c: typeof PAGE }) {
  const g = globalThis as unknown as Record<string, unknown>;
  if (g.__tandeskCapture === arg.bind) return;
  g.__tandeskCapture = arg.bind;
  const c = arg.c;
  const TEXT = ["text", "email", "tel", ""];
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
  const shown = (el: Element) => {
    const h = el as HTMLElement;
    const r = h.getBoundingClientRect();
    return h.isConnected && r.width > 2 && r.height > 2 && getComputedStyle(h).visibility !== "hidden";
  };
  const plain = (s: string | null, max = 60): s is string => !!s && s.length <= max && !/["\\\u0000-\u001f]/.test(s);
  const stable = (id: string) => id.length <= 40 && /^[A-Za-z][\w-]*$/.test(id) && !/\d{3,}/.test(id) && !id.split(/[-_]/).some((p) => p.length >= 6 && /[a-z]/i.test(p) && /\d/.test(p));
  const textOf = (el: Element) => {
    if (el.tagName === "INPUT") {
      const t = (el as HTMLInputElement).type;
      return norm(t === "image" ? el.getAttribute("alt") : t === "submit" || t === "button" ? el.getAttribute("value") : "");
    }
    return norm((el as HTMLElement).innerText || el.getAttribute("aria-label") || el.getAttribute("title")).slice(0, 200);
  };
  const matches = (l: Locator) => {
    let found: Element[];
    try {
      found = [...document.querySelectorAll(l.css)].filter(shown);
    } catch {
      return [];
    }
    return l.text === undefined ? found : found.filter((e) => textOf(e).toLowerCase() === l.text!.toLowerCase());
  };
  const pathOf = (el: Element) => {
    const parts: string[] = [];
    let e: Element | null = el;
    for (let n = 0; e && e !== document.body && n < 8; n++) {
      if (e !== el && e.id && stable(e.id)) {
        parts.unshift(`#${CSS.escape(e.id)}`);
        break;
      }
      const tag = e.tagName;
      const parent: Element | null = e.parentElement;
      const same = parent ? [...parent.children].filter((x) => x.tagName === tag) : [];
      parts.unshift(same.length > 1 ? `${tag.toLowerCase()}:nth-of-type(${same.indexOf(e) + 1})` : tag.toLowerCase());
      e = parent;
    }
    return parts.join(" > ");
  };
  const locsOf = (el: Element, button: boolean) => {
    const out: Locator[] = [];
    const tag = el.tagName.toLowerCase();
    const add = (css: string, text?: string) => {
      if (!css || out.length >= 4 || out.some((o) => o.css === css && o.text === text)) return;
      const l: Locator = text === undefined ? { css } : { css, text };
      const m = matches(l);
      if (m.length === 1 && m[0] === el) out.push(l);
    };
    const attr = (n: string) => el.getAttribute(n);
    if (el.id && stable(el.id)) add(`#${CSS.escape(el.id)}`);
    const name = attr("name");
    if (plain(name) && !/\d{4,}/.test(name)) add(`${tag}[name="${name}"]`);
    const ac = attr("autocomplete");
    if (plain(ac) && !/^(on|off)$/i.test(ac)) add(`${tag}[autocomplete="${ac}"]`);
    for (const t of ["data-testid", "data-test", "data-qa", "data-cy"]) {
      const v = attr(t);
      if (plain(v)) add(`[${t}="${v}"]`);
    }
    const type = tag === "input" ? (el as HTMLInputElement).type : "";
    if (type === "password" || type === "email") add(`input[type="${type}"]`);
    const text = button ? textOf(el) : "";
    if (plain(text)) add(c.clickable, text);
    if (!out.length) add(pathOf(el), plain(text) ? text : undefined);
    return out;
  };
  const words = (el: HTMLInputElement) =>
    [el.name, el.id, el.getAttribute("autocomplete"), el.getAttribute("aria-label"), el.placeholder, ...[...(el.labels ?? [])].map((l) => l.textContent)]
      .join(" ")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
  const otpRe = new RegExp(c.otp, "i");
  const notOtpRe = new RegExp(c.notOtp, "i");
  const freshRe = new RegExp(c.fresh, "i");
  const userRe = new RegExp(c.user, "i");
  const isOtp = (el: HTMLInputElement) => {
    if ((el.getAttribute("autocomplete") ?? "").includes("one-time-code")) return true;
    const w = words(el);
    if (w.some((x) => notOtpRe.test(x))) return false;
    return w.some((x) => otpRe.test(x)) || (el.inputMode === "numeric" && el.maxLength > 0 && el.maxLength <= 8);
  };
  const inputs = () => [...document.querySelectorAll("input")];
  const isFresh = (el: HTMLInputElement, all: HTMLInputElement[]) => {
    const pw = all.filter((x) => x.type === "password" && shown(x));
    if ((el.getAttribute("autocomplete") ?? "") === "new-password" && pw.length > 1) return true;
    return words(el).some((x) => freshRe.test(x));
  };
  const snap = (how?: { act: "click" | "enter"; el?: Element }) => {
    const send = g[arg.bind];
    if (typeof send !== "function") return;
    const all = inputs();
    const pws = all.filter((x) => x.type === "password" && x.value && shown(x));
    const pass = pws.find((x) => !isFresh(x, all)) ?? null;
    const fresh = !pass && pws.length > 0;
    const texts = all.filter((x) => TEXT.includes(x.getAttribute("type") ?? "") && TEXT.includes(x.type) && x.value && shown(x) && !isOtp(x));
    let user: HTMLInputElement | null = null;
    if (pass) {
      const before = texts.filter((x) => (x.form ?? null) === (pass.form ?? null) && x.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING);
      user = before.filter((x) => x.type === "email" || words(x).some((w) => userRe.test(w))).pop() ?? before.pop() ?? null;
    } else {
      const liked = texts.filter((x) => x.type === "email" || words(x).some((w) => userRe.test(w)));
      user = liked.length === 1 ? liked[0] : texts.length === 1 ? texts[0] : null;
    }
    const otp = all.some((x) => x.value && shown(x) && TEXT.concat("number", "password").includes(x.type) && isOtp(x));
    if (!pass && !user && !otp && !fresh) return;
    const field = (x: HTMLInputElement | null) => (x ? { v: x.value, locs: locsOf(x, false) } : undefined);
    let moved: { act: "click" | "enter"; locs: Locator[]; text?: string } | undefined;
    if (how) moved = how.el ? { act: how.act, locs: locsOf(how.el, how.act === "click"), ...(how.act === "click" ? { text: textOf(how.el).slice(0, 80) } : {}) } : { act: how.act, locs: [] };
    try {
      (send as (s: string) => void)(JSON.stringify({ url: location.href, user: field(user), pass: field(pass), otp, fresh, how: moved }));
    } catch {}
  };
  // A click or Enter sends the form too: its submit right after says nothing new.
  let moved = 0;
  document.addEventListener("click", (e) => {
    const el = (e.target as Element | null)?.closest?.(c.clickable);
    if (el) (moved = Date.now()), snap({ act: "click", el });
  }, true);
  document.addEventListener("keydown", (e) => {
    const t = e.target as Element | null;
    if (e.key === "Enter" && t?.tagName === "INPUT") (moved = Date.now()), snap({ act: "enter", el: t });
  }, true);
  document.addEventListener("submit", () => Date.now() - moved > 1000 && snap({ act: "enter" }), true);
  let t: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener("change", () => (clearTimeout(t), (t = setTimeout(() => snap(), 150))), true);
  addEventListener("pagehide", () => snap(), true);
}

/** A report as it came over DevTools: checked, else dropped. */
export function readHit(payload: string, at: number): Hit | null {
  if (typeof payload !== "string" || payload.length > MAX_REPORT) return null;
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(payload);
  } catch {
    return null;
  }
  const locs = (v: unknown): Locator[] =>
    Array.isArray(v) ? v.filter((l) => typeof l?.css === "string" && l.css.length <= 300 && (l.text === undefined || (typeof l.text === "string" && l.text.length <= 300))).slice(0, 4).map((l) => (l.text === undefined ? { css: l.css } : { css: l.css, text: l.text })) : [];
  const field = (v: unknown, max: number): Field | undefined => {
    const f = v as { v?: unknown; locs?: unknown } | undefined;
    return f && typeof f.v === "string" && f.v && f.v.length <= max ? { v: f.v, locs: locs(f.locs) } : undefined;
  };
  if (typeof r.url !== "string" || r.url.length > 4096) return null;
  const how = r.how as { act?: unknown; locs?: unknown; text?: unknown } | undefined;
  return {
    at,
    url: r.url,
    user: field(r.user, 512),
    pass: field(r.pass, 1024),
    otp: r.otp === true,
    fresh: r.fresh === true,
    how: how && (how.act === "click" || how.act === "enter") ? { act: how.act, locs: locs(how.locs), ...(typeof how.text === "string" ? { text: how.text.slice(0, 80) } : {}) } : undefined,
  };
}

const httpsHost = (url: string) => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? u.hostname : "";
  } catch {
    return "";
  }
};

/**
 * What the reports add up to: the last password typed into a sign-in form over https, the username
 * typed on the same site before it (same form, or the step before), the page the sign-in started on,
 * and the steps between them. Null without such a password.
 */
export function settle(hits: Hit[]): Settled | null {
  let p = -1;
  for (let i = hits.length - 1; i >= 0 && p < 0; i--) if (hits[i].pass && httpsHost(hits[i].url)) p = i;
  if (p < 0) return null;
  const P = hits[p];
  const host = httpsHost(P.url);
  const site = siteOf(host);
  const onSite = (h: Hit) => !!httpsHost(h.url) && siteOf(httpsHost(h.url)) === site;
  // The username: in the password's own report, else the last one typed on the site before it.
  let u = P.user ? p : -1;
  for (let i = p - 1; i >= 0 && u < 0; i--) if (hits[i].user && !hits[i].pass && onSite(hits[i])) u = i;
  const U = u >= 0 ? hits[u] : null;
  const username = U?.user?.v ?? "";
  const password = P.pass!.v;
  const twofa = hits.slice(p + 1).some((h) => h.otp);
  const known = Object.entries(PLATFORMS).find(([, pl]) => pl.hosts.includes(host));
  const start = new URL((U ?? P).url);
  const url = known ? null : start.origin + start.pathname;
  // Steps keep no value: a locator that holds the username or password (a field named after it) is dropped.
  const secrets = [username, password].filter((s) => s.length >= 3).map((s) => s.toLowerCase());
  const clean = (locs: Locator[]) => locs.filter((l) => !secrets.some((s) => l.css.toLowerCase().includes(s) || (l.text ?? "").toLowerCase().includes(s)));
  const fill = (field: "username" | "password", f: Field): Step | null => {
    const locs = clean(f.locs);
    return locs.length ? { act: "fill", field, locs } : null;
  };
  const after = (h: Hit, f: Field): Step | null => {
    if (h.how?.act === "click") {
      const locs = clean(h.how.locs);
      return locs.length ? { act: "click", locs } : null;
    }
    const locs = clean(h.how?.locs.length ? h.how.locs : f.locs);
    return locs.length ? { act: "enter", locs } : null;
  };
  // What sent the password on: the last report of it that came with a click or Enter (a field's
  // change can report after the click that caused it).
  let sent: Hit = P;
  for (const h of hits) if (h.how && h.pass?.v === password && onSite(h)) sent = h;
  let steps: (Step | null)[] = [];
  if (U && u === p) steps = [fill("username", U.user!), fill("password", P.pass!), after(sent, P.pass!)];
  else if (U) {
    // What sent the username on: the last move with it before the password was typed.
    let moved: Hit | null = null;
    for (let i = u; i < p; i++) if (hits[i].how && hits[i].user?.v === username && !hits[i].pass) moved = hits[i];
    steps = [fill("username", U.user!), after(moved ?? U, U.user!), fill("password", P.pass!), after(sent, P.pass!)];
  } else steps = [fill("password", P.pass!), after(sent, P.pass!)];
  let checked: Step[] | null = null;
  if (!known && steps.every(Boolean)) {
    try {
      checked = checkSteps(steps);
    } catch {
      checked = null;
    }
  }
  return {
    platform: known?.[0] ?? "other",
    url,
    site,
    host,
    label: known ? known[1].name : host.replace(/^www\./, "").slice(0, 60),
    username,
    password,
    steps: checked,
    twofa,
  };
}

/** A username as shown back: enough to tell accounts apart, not the whole of it. */
export function masked(username: string): string {
  if (!username) return "";
  const [name, domain] = username.split("@");
  const head = name.length <= 2 ? name.slice(0, 1) : name.slice(0, 2);
  return `${head}…${domain ? `@${domain}` : ""}`;
}

export type CaptureScope = { handoff: string } | { vm: string };
type Running = {
  vm: string;
  scope: CaptureScope;
  bind: string;
  world: string;
  hits: Hit[];
  sessions: Map<Page, { cdp: CDPSession; script: string }>;
  contexts: BrowserContext[];
  onPage: (p: Page) => void;
  started: number;
  timer: ReturnType<typeof setInterval>;
};

export function createCapture(db: Db, core: Core, browser: BrowserApi, vault: Vault, accounts?: Accounts) {
  const running = new Map<string, Running>();
  const recipes = createRecipes(db);
  const source = `(${watchPage.toString()})`;

  function driving(scope: CaptureScope): string | null {
    if ("handoff" in scope) {
      const h = core.getHandoff(scope.handoff);
      return h?.status === "active" && core.getVm(h.vm)?.controller === "human" ? h.vm : null;
    }
    return core.getVm(scope.vm)?.controller === "human" ? scope.vm : null;
  }

  async function attach(c: Running, page: Page) {
    if (c.sessions.has(page) || page.isClosed()) return;
    const context = page.context();
    const cdp = await context.newCDPSession(page);
    const expr = `${source}(${JSON.stringify({ bind: c.bind, c: PAGE })})`;
    cdp.on("Runtime.bindingCalled", (e: { name: string; payload: string }) => {
      if (e.name !== c.bind || running.get(c.vm) !== c) return;
      const hit = readHit(e.payload, Date.now());
      if (!hit) return;
      c.hits.push(hit);
      if (c.hits.length > MAX_HITS) c.hits.splice(0, c.hits.length - MAX_HITS);
      core.changes.emit("change", "capture");
    });
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Runtime.addBinding", { name: c.bind, executionContextName: c.world });
    const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: expr, worldName: c.world });
    c.sessions.set(page, { cdp, script: identifier });
    // The pages already open: an isolated world in each frame, with the listener in it.
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const frames: { frame: { id: string } }[] = [];
    const walk = (t: { frame: { id: string }; childFrames?: unknown[] }) => {
      frames.push(t);
      for (const ch of (t.childFrames ?? []) as (typeof t)[]) walk(ch);
    };
    walk(frameTree as { frame: { id: string }; childFrames?: unknown[] });
    for (const f of frames) {
      try {
        const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: f.frame.id, worldName: c.world });
        await cdp.send("Runtime.evaluate", { expression: expr, contextId: executionContextId });
      } catch {}
    }
  }

  async function detach(c: Running) {
    clearInterval(c.timer);
    for (const ctx of c.contexts) ctx.off("page", c.onPage);
    for (const [, s] of c.sessions) {
      await s.cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: s.script }).catch(() => {});
      await s.cdp.send("Runtime.removeBinding", { name: c.bind }).catch(() => {});
      await s.cdp.detach().catch(() => {});
    }
    c.sessions.clear();
  }

  /** Forget a capture: what it saw, password included, goes. */
  async function drop(c: Running) {
    if (running.get(c.vm) === c) running.delete(c.vm);
    for (const h of c.hits) {
      if (h.pass) h.pass.v = "";
      if (h.user) h.user.v = "";
    }
    c.hits.length = 0;
    await detach(c);
    core.changes.emit("change", "capture");
  }

  async function start(scope: CaptureScope) {
    const vm = driving(scope);
    if (!vm) throw new UserError("handoff" in scope ? "Open the handoff first: capturing works while you have the desktop." : "Take over the desktop first: capturing works while you're driving.");
    if (!vault.devices().some((d) => d.status === "approved")) throw new UserError("Set up a device under Sign-ins in the Tandesk app first: a captured password is saved only for your devices' keys.");
    const old = running.get(vm);
    if (old) await drop(old);
    const contexts = await browser.contexts(vm);
    const c: Running = {
      vm,
      scope,
      bind: `tandeskCapture_${randomToken(9).replace(/-/g, "_")}`,
      world: `tandesk-capture-${randomToken(6)}`,
      hits: [],
      sessions: new Map(),
      contexts,
      onPage: () => {},
      started: Date.now(),
      timer: setInterval(() => {
        // Handed back, or left too long: nothing is saved.
        if (!driving(scope) || Date.now() - c.started > CAPTURE_MS) void drop(c);
      }, 2000),
    };
    c.onPage = (p: Page) => void attach(c, p).catch(() => {});
    running.set(vm, c);
    for (const ctx of contexts) {
      ctx.on("page", c.onPage);
      for (const p of ctx.pages()) await attach(c, p).catch(() => {});
    }
    core.log(vm, "you (vault)", "capturing a sign-in");
    core.changes.emit("change", "capture");
    return state(vm);
  }

  /** What the panel shows while capturing: where, and which of username, password and code it saw. */
  function state(vm: string) {
    const c = running.get(vm);
    if (!c) return null;
    const s = settle(c.hits);
    const last = [...c.hits].reverse().find((h) => h.user || h.pass);
    return { on: true, host: s?.host ?? (last ? httpsHost(last.url) : ""), username: !!(s?.username || last?.user), password: !!s, twofa: !!s?.twofa, since: c.started };
  }

  async function cancel(vm: string) {
    const c = running.get(vm);
    if (c) {
      await drop(c);
      core.log(vm, "you (vault)", "capture cancelled");
    }
  }

  /**
   * Save what was captured. `owner`: the owner signed in to the app, who may replace the sign-in
   * saved before for the same account on the same site; whoever holds only a handoff link adds one.
   */
  async function save(vm: string, owner: boolean) {
    const c = running.get(vm);
    if (!c) throw new UserError("Nothing is being captured on this desktop.");
    const got = settle(c.hits);
    await drop(c);
    if (!got) throw new UserError("Tandesk saw no password typed into a sign-in form over https, so nothing was saved. Tap Capture sign-in, then sign in in the live view.");
    try {
      const devs = vault.devices().filter((d) => d.status === "approved");
      if (!devs.length) throw new UserError("Set up a device under Sign-ins first.");
      const account = got.username && accounts ? accounts.accountId(got.username) : "";
      const same = account && accounts ? accounts.entriesOf(account).map((id) => vault.entry(id)).filter((e) => !!e && siteOfEntry(e) === got.site) : [];
      const keep = owner ? same.find((e) => e!.platform === got.platform && e!.url === got.url) : undefined;
      const entry = { id: keep?.id ?? `ent_${randomToken(12)}`, platform: got.platform, url: got.url };
      const sealed: Record<string, unknown> = {};
      for (const d of devs) sealed[d.id] = await seal(entry, { id: d.id, enc_key: d.enc_key as JsonWebKey }, got);
      const gone = owner ? same.filter((e) => e!.id !== entry.id).map((e) => e!.id) : [];
      vault.saveBatch({ save: [{ ...entry, label: keep?.label ?? got.label, enabled: keep ? !!keep.enabled : true, sealed }], delete: gone });
      let learned = 0;
      if (got.steps) {
        const before = recipes.list().find((r) => r.domain === got.site);
        // Steps that already signed in stay; the owner's own are better than none or unproven ones.
        if (!before?.last_ok_at) {
          recipes.save(got.site, got.steps, "captured");
          learned = got.steps.length;
        }
      }
      if (account) accounts?.recordId(got.site, account, entry.id);
      core.log(vm, "you (vault)", "sign-in captured", got.label);
      core.changes.emit("change", "vault");
      return { saved: true, label: got.label, site: got.site, username: masked(got.username), replaced: !!keep || gone.length > 0, twofa: got.twofa, learned };
    } finally {
      got.password = "";
      got.username = "";
    }
  }

  /** When the owner hands the desktop back (Done, Continue): a running capture is saved first. */
  async function finishFor(vm: string, owner: boolean) {
    if (!running.has(vm)) return null;
    try {
      return await save(vm, owner);
    } catch (err) {
      return { saved: false, error: err instanceof UserError ? err.message : "The sign-in could not be saved." };
    }
  }

  return { start, state, cancel, save, finishFor, running: (vm: string) => running.has(vm) };
}

export type Capture = ReturnType<typeof createCapture>;
