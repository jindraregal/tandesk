// Browser control over CDP. Chromium in the desktop listens on its own loopback
// only; a local TCP listener per desktop bridges each connection through a
// `docker exec socat` stream, and Playwright attaches to the *same* visible
// browser the human sees in the takeover view (same tabs, same logins).
import { createServer, type Server } from "node:net";
import { chromium, type Browser, type Page } from "playwright-core";
import type { DockerApi } from "./docker.ts";

const CDP_PORT = 9222;
const CAPTCHA = /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|arkoselabs|funcaptcha|captcha-delivery|geo\.captcha/i;

/**
 * Playwright selectors, plus the shorthands the tool descriptions promise: label=, placeholder=,
 * alt=, title=, testid= map to the matching getBy* locators (Playwright has no such engines).
 */
export function locate(p: Page, target: string) {
  const m = target.match(/^(label|placeholder|alt|title|testid)=(.+)$/s);
  if (!m) return p.locator(target);
  const value = m[2].trim().replace(/^(["'])(.*)\1$/s, "$2");
  switch (m[1]) {
    case "label": return p.getByLabel(value);
    case "placeholder": return p.getByPlaceholder(value);
    case "alt": return p.getByAltText(value);
    case "title": return p.getByTitle(value);
    default: return p.getByTestId(value);
  }
}

type Session = { server: Server; port: number; browser: Browser; current: number };

export function createBrowser(docker: DockerApi) {
  const sessions = new Map<string, Session>();
  const connecting = new Map<string, Promise<Session>>();

  async function cdpVersion(vm: string): Promise<{ webSocketDebuggerUrl: string } | null> {
    // As `desk`: Claude's own user is firewalled off the DevTools port.
    const r = await docker.exec(vm, ["curl", "-sf", "--noproxy", "*", "-m", "2", `http://127.0.0.1:${CDP_PORT}/json/version`], { as: "desk" });
    if (r.exitCode !== 0) return null;
    try {
      return JSON.parse(r.stdout.toString());
    } catch {
      return null;
    }
  }

  /** Start Chromium if the human (or a crash) closed it, and wait for DevTools. */
  async function ensureChromium(vm: string) {
    if (await cdpVersion(vm)) return;
    await docker.exec(vm, ["supervisorctl", "start", "chromium"], { as: "root" });
    for (let i = 0; i < 40; i++) {
      if (await cdpVersion(vm)) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("Chromium did not start (DevTools not answering on :9222)");
  }

  async function connect(vm: string): Promise<Session> {
    await ensureChromium(vm);
    const server = createServer(async (sock) => {
      sock.pause();
      try {
        const pipe = await docker.bridge(vm, CDP_PORT);
        sock.pipe(pipe).pipe(sock);
        sock.resume();
        sock.on("close", () => pipe.destroy());
        pipe.on("close", () => sock.destroy());
        pipe.on("error", () => sock.destroy());
        sock.on("error", () => pipe.destroy());
      } catch {
        sock.destroy();
      }
    });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
    const port = (server.address() as { port: number }).port;
    const version = await cdpVersion(vm);
    const path = new URL(version!.webSocketDebuggerUrl).pathname;
    const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${port}${path}`, { timeout: 20_000 });
    const session: Session = { server, port, browser, current: -1 };
    browser.on("disconnected", () => {
      server.close();
      if (sessions.get(vm) === session) sessions.delete(vm);
    });
    sessions.set(vm, session);
    return session;
  }

  async function session(vm: string): Promise<Session> {
    const s = sessions.get(vm);
    if (s?.browser.isConnected()) return s;
    if (!connecting.has(vm)) connecting.set(vm, connect(vm).finally(() => connecting.delete(vm)));
    return connecting.get(vm)!;
  }

  function pages(s: Session): Page[] {
    return s.browser.contexts().flatMap((c) => c.pages());
  }

  /** The tab tools act on: the last one selected, else the newest. Opens one if none. */
  async function page(vm: string): Promise<Page> {
    const s = await session(vm);
    let all = pages(s);
    if (all.length === 0) {
      const ctx = s.browser.contexts()[0] ?? (await s.browser.newContext());
      await ctx.newPage();
      all = pages(s);
    }
    const p = all[s.current] ?? all[all.length - 1];
    await p.bringToFront().catch(() => {});
    return p;
  }

  /**
   * The tab the owner sees in the live view: the selected one when it is visible, else the first
   * visible one, else the one tools act on. Unlike page(), it brings no tab to the front.
   */
  async function visiblePage(vm: string): Promise<Page> {
    const s = await session(vm);
    const all = pages(s);
    const shown = await shownOf(all);
    if (all[s.current] && shown[s.current]) return all[s.current];
    const i = shown.indexOf(true);
    return i >= 0 ? all[i] : page(vm);
  }

  /** Which tabs are on screen; one that doesn't answer within a second counts as hidden. */
  function shownOf(all: Page[]): Promise<boolean[]> {
    return Promise.all(
      all.map((p) => Promise.race([p.evaluate(() => document.visibilityState === "visible").catch(() => false), new Promise<boolean>((r) => setTimeout(() => r(false), 1000))])),
    );
  }

  /**
   * The address of the tab visiblePage() would pick, or "" when Chromium isn't running. It only
   * looks: it doesn't start Chromium, open a tab or bring one to the front, so it is safe to poll.
   */
  async function peekUrl(vm: string): Promise<string> {
    try {
      let s = sessions.get(vm);
      if (!s?.browser.isConnected()) {
        if (!(await cdpVersion(vm))) return "";
        s = await session(vm);
      }
      const all = pages(s);
      const shown = await shownOf(all);
      const i = shown.indexOf(true);
      const p = all[s.current] && shown[s.current] ? all[s.current] : i >= 0 ? all[i] : (all[s.current] ?? all[all.length - 1]);
      return p?.url() ?? "";
    } catch {
      return "";
    }
  }

  async function pageInfo(p: Page) {
    const captcha = p.frames().some((f) => CAPTCHA.test(f.url())) || CAPTCHA.test(p.url());
    return {
      url: p.url(),
      title: await p.title().catch(() => ""),
      ...(captcha ? { captcha: "A captcha/bot challenge seems to be on this page. Don't try to solve it: call request_human." } : {}),
    };
  }

  async function snapshot(p: Page, selector = "body", mode: "aria" | "text" = "aria", maxChars = 20_000) {
    const loc = locate(p, selector).first();
    const raw = mode === "text" ? await loc.innerText({ timeout: 10_000 }) : await loc.ariaSnapshot({ timeout: 10_000 });
    return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n… [truncated ${raw.length - maxChars} chars; snapshot a narrower selector]` : raw;
  }

  async function tabs(vm: string) {
    const s = await session(vm);
    const all = pages(s);
    const cur = all[s.current] ?? all[all.length - 1];
    return Promise.all(all.map(async (p, i) => ({ index: i, url: p.url(), title: await p.title().catch(() => ""), current: p === cur })));
  }

  async function selectTab(vm: string, index: number) {
    const s = await session(vm);
    const all = pages(s);
    if (!all[index]) throw new Error(`no tab ${index}`);
    s.current = index;
    await all[index].bringToFront();
  }

  async function newTab(vm: string, url?: string) {
    const s = await session(vm);
    const ctx = s.browser.contexts()[0] ?? (await s.browser.newContext());
    const p = await ctx.newPage();
    s.current = pages(s).indexOf(p);
    if (url) await p.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    return p;
  }

  async function closeTab(vm: string, index: number) {
    const s = await session(vm);
    const all = pages(s);
    if (!all[index]) throw new Error(`no tab ${index}`);
    await all[index].close();
    s.current = -1;
  }

  /**
   * Attach files that exist on the desktop to a page's upload field, without the native file
   * dialog: CDP sets them on the <input type=file> directly. If `target` is a button or link
   * that opens a chooser, the chooser is intercepted and filled instead. Paths are on the
   * desktop and must be readable by Chromium, i.e. the screen user (see docker.copyToScreen).
   */
  async function upload(vm: string, target: string, paths: string[]) {
    const p = await page(vm);
    const cdp = await p.context().newCDPSession(p);
    try {
      const loc = locate(p, target).first();
      await loc.waitFor({ state: "attached", timeout: 15_000 });
      const isInput = await loc.evaluate((el) => el instanceof HTMLInputElement && el.type === "file");
      if (isInput) {
        const mark = Math.random().toString(36).slice(2);
        await loc.evaluate((el, m) => el.setAttribute("data-tandesk-upload", m), mark);
        const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
        const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: `[data-tandesk-upload="${mark}"]` });
        if (!nodeId) throw new Error("upload field is inside a frame; target the frame's page or use the desktop tools");
        await cdp.send("DOM.setFileInputFiles", { files: paths, nodeId });
        await loc.evaluate((el) => el.removeAttribute("data-tandesk-upload"));
      } else {
        await cdp.send("Page.enable");
        await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });
        const opened = new Promise<{ backendNodeId?: number }>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error("clicking the target didn't open a file chooser; target the <input type=file> itself")), 10_000);
          cdp.once("Page.fileChooserOpened", (ev) => {
            clearTimeout(t);
            resolve(ev);
          });
        });
        await loc.click({ timeout: 15_000 });
        const ev = await opened;
        if (!ev.backendNodeId) throw new Error("the page opened a chooser without an upload field (e.g. a folder picker); use the desktop tools");
        await cdp.send("DOM.setFileInputFiles", { files: paths, backendNodeId: ev.backendNodeId });
        await cdp.send("Page.setInterceptFileChooserDialog", { enabled: false });
      }
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  /** After a human hands back: empty any password field still on screen, so nothing typed lingers in the DOM. */
  async function clearPasswords(vm: string) {
    const s = sessions.get(vm);
    if (!s?.browser.isConnected()) return;
    for (const p of pages(s)) {
      for (const f of p.frames()) {
        await f
          .evaluate(() => document.querySelectorAll<HTMLInputElement>('input[type="password"]').forEach((i) => (i.value = "")))
          .catch(() => {});
      }
    }
  }

  async function disconnect(vm: string) {
    const s = sessions.get(vm);
    sessions.delete(vm);
    // close() on a CDP-attached browser only detaches; Chromium keeps running.
    await s?.browser.close().catch(() => {});
    s?.server.close();
  }

  /**
   * Quit Chromium the way closing its window does, before the container stops: a SIGTERM may end it
   * before it writes cookies and the open tabs to the profile, which then loses recent logins.
   */
  async function shutdown(vm: string) {
    if (!(await cdpVersion(vm).catch(() => null))) return;
    try {
      const s = await session(vm);
      const cdp = await s.browser.newBrowserCDPSession();
      await cdp.send("Browser.close").catch(() => {});
      for (let i = 0; i < 40 && (await cdpVersion(vm).catch(() => null)); i++) await new Promise((r) => setTimeout(r, 250));
    } catch (err: any) {
      console.warn(`[browser] closing Chromium on ${vm}:`, err?.message ?? err);
    }
    await disconnect(vm);
  }

  return { page, visiblePage, peekUrl, pageInfo, snapshot, tabs, selectTab, newTab, closeTab, upload, clearPasswords, disconnect, shutdown };
}

export type BrowserApi = ReturnType<typeof createBrowser>;
