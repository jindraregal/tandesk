import { fileURLToPath } from "node:url";
// HTTP: the MCP endpoint, the PWA's JSON API, signed file links, handoff links,
// and the VNC WebSocket bridge. Plain node:http, no framework.
import { createHmac, randomUUID } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Transform, pipeline } from "node:stream";
import { extname, join, normalize, resolve } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer, type WebSocket } from "ws";
import { SIZES, type Config } from "./config.ts";
import { safeEqual, sign, verify } from "./crypto.ts";
import { UserError, type Core, type PowerAction, type Principal } from "./core.ts";
import type { BrowserApi } from "./browser.ts";
import type { Desktop } from "./desktop.ts";
import { HOME, type DockerApi, type RunAs } from "./docker.ts";
import { createMcpServer } from "./mcp.ts";
import type { Push } from "./push.ts";
import { requestOrigin, type Tokens } from "./tokens.ts";
import { PLATFORMS, siteOfEntry, sitesOf, type Vault } from "./vault.ts";
import type { SignIn } from "./signin.ts";
import type { Accounts } from "./accounts.ts";
import type { Capture } from "./capture.ts";

type Ctx = { config: Config; core: Core; docker: DockerApi; desktop: Desktop; browser: BrowserApi; push: Push; tokens: Tokens; vault: Vault; signin: SignIn; accounts?: Accounts; capture?: Capture };

const UI_DIR = resolve(fileURLToPath(new URL("../../ui", import.meta.url)));
const NOVNC_DIR = resolve(fileURLToPath(new URL("../node_modules/@novnc/novnc", import.meta.url)));
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
};
const UI_COOKIE = "tandesk";
const HANDOFF_COOKIE = "tandesk_h";
const MAX_UPLOAD = 1024 * 1024 * 1024;
const LOGIN_WINDOW_MS = 15 * 60_000;
/** Wrong passwords allowed per address, and from all addresses together, per window. */
const LOGIN_MAX_PER_IP = 10;
const LOGIN_MAX_TOTAL = 200;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createHttp(ctx: Ctx) {
  const { config, core, docker, desktop, push, tokens, vault, signin } = ctx;
  const key = config.secrets.signingKey;
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; lastSeen: number; tokenId: string; client: string }>();
  const loginAttempts = new Map<string, { n: number; since: number }>();
  let loginFailures = { n: 0, since: 0 };
  /** Ties the sign-in cookie to the current password: changing ADMIN_PASSWORD signs every browser out. */
  const passwordMark = createHmac("sha256", key).update(`password:${config.adminPassword}`).digest("base64url").slice(0, 16);
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (p) => (p.has("binary") ? "binary" : false) });
  /** Live views opened through a handoff link. They end with the handoff, not when the guest's tab closes. */
  const guests = new Map<WebSocket, string>();
  core.changes.on("change", () => {
    for (const [ws, id] of guests) if (!["pending", "active"].includes(core.getHandoff(id)?.status ?? "")) ws.close();
  });

  // ---- helpers ------------------------------------------------------------

  const cookies = (req: IncomingMessage) =>
    Object.fromEntries((req.headers.cookie ?? "").split(";").map((c) => c.trim().split("=")).filter((kv) => kv.length === 2)) as Record<string, string>;

  function setCookie(res: ServerResponse, name: string, value: string, maxAge: number, path = "/") {
    const flags = [`Path=${path}`, "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`, ...(config.secureCookies ? ["Secure"] : [])];
    res.appendHeader("Set-Cookie", `${name}=${value}; ${flags.join("; ")}`);
  }

  const isAdmin = (req: IncomingMessage) => verify<{ p?: string }>(key, "ui", cookies(req)[UI_COOKIE])?.p === passwordMark;

  /** A handoff cookie grants the takeover view of one desktop while the handoff is live. */
  function handoffGrant(req: IncomingMessage): { id: string; vm: string } | null {
    const g = verify<{ id: string; vm: string }>(key, "handoff", cookies(req)[HANDOFF_COOKIE]);
    if (!g) return null;
    const h = core.getHandoff(g.id);
    return h && ["pending", "active"].includes(h.status) ? { id: h.id, vm: h.vm } : null;
  }

  /**
   * What the sign-in panel shows while the owner drives a desktop: the vault's sign-ins for the site
   * open there. The owner, signed in to the app, also gets how many others there are, to list from
   * the vault when wanted. `any`: the vault has sign-ins, so another page can bring some up.
   */
  async function signInOffer(vm: string, owner: boolean) {
    const offer = await signin.suggest(vm);
    const entries = offer.entries.filter((e) => e.match);
    // canCapture: a sign-in typed in the live view can be saved, sealed for the approved devices.
    const canCapture = !!ctx.capture && vault.devices().some((d) => d.status === "approved");
    return { entries, others: owner ? offer.entries.length - entries.length : 0, any: offer.entries.length > 0, host: offer.host, running: signin.running(vm), capture: ctx.capture?.state(vm) ?? null, canCapture, ended: false };
  }

  function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : Buffer.isBuffer(body) ? "application/octet-stream" : "application/json", "Cache-Control": "no-store", ...headers });
    res.end(data);
  }

  async function body(req: IncomingMessage, limit = 1024 * 1024): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new HttpError(413, "too large");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  const jsonBody = async (req: IncomingMessage, limit?: number) => {
    const raw = await body(req, limit);
    if (!raw.length) return {};
    try {
      return JSON.parse(raw.toString("utf8"));
    } catch {
      throw new HttpError(400, "invalid JSON");
    }
  };

  /** The request body as a stream that fails with 413 past `limit`, for uploads that must not sit in memory. */
  function limited(req: IncomingMessage, limit: number) {
    let size = 0;
    const counted = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        cb(size > limit ? new HttpError(413, "too large") : null, chunk);
      },
    });
    // pipeline, not pipe: a client that hangs up mid-upload must end the stream with an error.
    return pipeline(req, counted, () => {});
  }

  function serveFile(res: ServerResponse, file: string, cache = "no-cache") {
    res.writeHead(200, { "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Cache-Control": cache });
    createReadStream(file).pipe(res);
  }

  function staticFrom(root: string, rel: string): string | null {
    const file = normalize(join(root, rel));
    if (!file.startsWith(root + "/") && file !== root) return null;
    return existsSync(file) && statSync(file).isFile() ? file : null;
  }

  const homePath = (p: string | null) => (!p ? `${HOME}/Shared` : p.startsWith("/") ? p : `${HOME}/${p.replace(/^~\/?/, "")}`);

  // ---- MCP ----------------------------------------------------------------

  /** Bearer header, or the token as a path segment (/mcp/<token>) for clients that can't send headers. */
  const presentedToken = (req: IncomingMessage, pathToken?: string) => pathToken ?? req.headers.authorization?.replace(/^Bearer\s+/i, "");

  async function handleMcp(req: IncomingMessage, res: ServerResponse, pathToken?: string) {
    // Every request re-checks the key, so revoking one in the app cuts its sessions off at once.
    const token = tokens.verify(presentedToken(req, pathToken));
    if (!token) return send(res, 401, { error: "Unknown or revoked API key. Create one in the Tandesk app → Settings → API keys." }, { "WWW-Authenticate": "Bearer" });

    // No server-initiated stream: every response rides on its POST. Behind Cloudflare a
    // long-lived GET SSE stream stalls and blocks the client's next request (spec allows 405).
    if (req.method === "GET") return send(res, 405, { error: "SSE stream not offered; use POST" }, { Allow: "POST, DELETE" });

    const sid = req.headers["mcp-session-id"] as string | undefined;
    const parsed = req.method === "POST" ? await jsonBody(req) : undefined;
    const existing = sid ? sessions.get(sid) : undefined;
    if (existing) {
      if (existing.tokenId !== token.id) return send(res, 403, { error: "This session belongs to a different API key." });
      existing.lastSeen = Date.now();
      tokens.touch(token, req, existing.client);
      return existing.transport.handleRequest(req, res, parsed);
    }
    if (sid || req.method !== "POST" || !isInitializeRequest(parsed)) {
      // Unknown session (e.g. after a redeploy): 404 tells the client to initialize again.
      return send(res, sid ? 404 : 400, { jsonrpc: "2.0", error: { code: -32000, message: sid ? "Session not found" : "Initialize first" }, id: null });
    }

    const info = (parsed as { params?: { clientInfo?: { name?: string; version?: string } } }).params?.clientInfo;
    const client = `${info?.name ?? "client"}${info?.version ? ` ${info.version}` : ""}`.slice(0, 80);
    tokens.touch(token, req, client);
    let sessionId = "";
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessionId = id;
        sessions.set(id, { transport, lastSeen: Date.now(), tokenId: token.id, client });
      },
    });
    transport.onclose = () => sessionId && sessions.delete(sessionId);
    const server = createMcpServer(ctx, (): Principal => ({ sessionId, label: `${info?.name ?? "client"} · ${token.name} · ${sessionId.slice(0, 4)}` }));
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed);
  }

  function closeSessionsFor(tokenId: string) {
    for (const s of sessions.values()) if (s.tokenId === tokenId) s.transport.close().catch(() => {});
  }

  // Drop MCP sessions idle for a day.
  setInterval(() => {
    for (const [id, s] of sessions) if (Date.now() - s.lastSeen > 24 * 3600_000) s.transport.close().catch(() => {});
  }, 3600_000).unref();

  // ---- UI API -------------------------------------------------------------

  async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
    const path = url.pathname.slice(4); // strip /api
    const method = req.method ?? "GET";

    if (path === "/login" && method === "POST") {
      // Two limits on wrong passwords: per address, and for all addresses together. The address
      // comes from proxy headers a direct client can make up, so the second one is what holds then.
      const { ip } = requestOrigin(req);
      const now = Date.now();
      const fresh = <T extends { since: number }>(w: T | undefined) => (w && now - w.since < LOGIN_WINDOW_MS ? w : undefined);
      const a = fresh(loginAttempts.get(ip));
      const all = fresh(loginFailures);
      if ((a && a.n >= LOGIN_MAX_PER_IP) || (all && all.n >= LOGIN_MAX_TOTAL)) throw new HttpError(429, "Too many attempts, try again later.");
      const { password } = await jsonBody(req);
      if (typeof password !== "string" || !safeEqual(password, config.adminPassword)) {
        if (loginAttempts.size > 10_000) for (const [k, v] of loginAttempts) if (!fresh(v)) loginAttempts.delete(k);
        if (loginAttempts.size <= 10_000 || a) loginAttempts.set(ip, a ? { n: a.n + 1, since: a.since } : { n: 1, since: now });
        loginFailures = all ? { n: all.n + 1, since: all.since } : { n: 1, since: now };
        throw new HttpError(401, "Wrong password.");
      }
      loginAttempts.delete(ip);
      setCookie(res, UI_COOKIE, sign(key, "ui", { p: passwordMark }, 30 * 86400), 30 * 86400);
      return send(res, 200, { ok: true, url: config.publicUrl });
    }
    if (path === "/logout" && method === "POST") {
      setCookie(res, UI_COOKIE, "", 0);
      return send(res, 200, { ok: true });
    }

    // Everything below needs the signed-in owner, except a few handoff-scoped calls.
    const admin = isAdmin(req);
    const handoff = admin ? null : handoffGrant(req);
    if (method !== "GET" && req.headers["x-tandesk"] !== "1") throw new HttpError(403, "missing x-tandesk header");

    let m: RegExpMatchArray | null;
    // Dismiss is the owner's, from the app's list: whoever holds the link can only press Done.
    if ((m = path.match(/^\/handoffs\/([\w-]+)\/(done|activate|dismiss)$/)) && method === "POST") {
      if (!admin && (handoff?.id !== m[1] || m[2] === "dismiss")) throw new HttpError(401, "unauthorized");
      if (m[2] === "activate") {
        // Claude asked for a human: the desktop must be up even if it was stopped meanwhile.
        const h = core.activateHandoff(m[1]);
        if (h) await core.ensureRunning(h.vm);
      } else {
        const h = core.getHandoff(m[1]);
        // Done with a sign-in being captured: it is saved before the desktop goes back to Claude.
        let captured = null;
        if (h && m[2] === "dismiss") await ctx.capture?.cancel(h.vm);
        else if (h && ["pending", "active"].includes(h.status)) captured = (await ctx.capture?.finishFor(h.vm, admin)) ?? null;
        if (m[2] === "dismiss") core.dismissHandoff(m[1]);
        else core.finishHandoff(m[1], (await jsonBody(req)).note ?? null);
        if (h) await ctx.browser.clearPasswords(h.vm);
        return send(res, 200, { ok: true, captured });
      }
      return send(res, 200, { ok: true });
    }
    if ((m = path.match(/^\/handoffs\/([\w-]+)$/)) && method === "GET") {
      if (!admin && handoff?.id !== m[1]) throw new HttpError(401, "unauthorized");
      const h = core.getHandoff(m[1]);
      if (!h) throw new HttpError(404, "not found");
      return send(res, 200, { id: h.id, vm: h.vm, reason: h.reason, requester: h.requester, status: h.status });
    }

    // Sign-in from the vault, for whoever holds this handoff. The ciphertext is useless without a
    // device key, and a password posted here is only ever typed on the platform's own site.
    if ((m = path.match(/^\/handoffs\/([\w-]+)\/signin$/))) {
      if (!admin && handoff?.id !== m[1]) throw new HttpError(401, "unauthorized");
      const h = core.getHandoff(m[1]);
      if (!h) throw new HttpError(404, "not found");
      if (method === "GET") {
        const attempts = vault.history(100).filter((a) => a.handoff === h.id);
        // An ended handoff offers nothing more; `ended` tells the app to stop asking.
        if (h.status !== "pending" && h.status !== "active") return send(res, 200, { entries: [], others: 0, any: false, host: "", attempts, running: signin.running(h.vm), ended: true });
        // Asked for again every few seconds. Whoever holds only the handoff link (anyone it reached,
        // the model included) learns no more than the sign-ins for the site open in the desktop.
        return send(res, 200, { ...(await signInOffer(h.vm, admin)), attempts });
      }
      if (method === "POST") {
        const b = await jsonBody(req);
        const row = signin.start({ handoff: h.id }, String(b.entry ?? ""), b.username, b.password);
        b.username = b.password = undefined;
        return send(res, 200, row);
      }
    }
    // The same for the owner who took a desktop over in the app, without a handoff. Owner only: a
    // handoff link doesn't reach it.
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/signin$/))) {
      if (!admin) throw new HttpError(401, "unauthorized");
      const vm = core.getVm(m[1]);
      if (!vm) throw new HttpError(404, "no such desktop");
      if (method === "GET") {
        const attempts = vault.history(100).filter((a) => a.vm === vm.name && !a.handoff);
        // Handed back to Claude: nothing is offered until the owner takes over again.
        if (vm.controller !== "human") return send(res, 200, { entries: [], others: 0, any: false, host: "", attempts, running: signin.running(vm.name), ended: true });
        return send(res, 200, { ...(await signInOffer(vm.name, true)), attempts });
      }
      if (method === "POST") {
        const b = await jsonBody(req);
        const row = signin.start({ vm: vm.name }, String(b.entry ?? ""), b.username, b.password);
        b.username = b.password = undefined;
        return send(res, 200, row);
      }
    }
    // Capturing a sign-in (capture.ts): start watching while the owner signs in in the live view,
    // then save what was typed (sealed for the approved devices) or cancel. For whoever holds the
    // handoff, or the owner in a takeover; only the owner may replace a saved sign-in.
    if ((m = path.match(/^\/(handoffs|vms)\/([\w-]+)\/capture$/)) && method === "POST") {
      if (!ctx.capture) throw new HttpError(404, "not found");
      let scope: { handoff: string } | { vm: string };
      let vm: string;
      if (m[1] === "handoffs") {
        if (!admin && handoff?.id !== m[2]) throw new HttpError(401, "unauthorized");
        const h = core.getHandoff(m[2]);
        if (!h) throw new HttpError(404, "not found");
        scope = { handoff: h.id };
        vm = h.vm;
      } else {
        if (!admin) throw new HttpError(401, "unauthorized");
        if (!core.getVm(m[2])) throw new HttpError(404, "no such desktop");
        scope = { vm: m[2] };
        vm = m[2];
      }
      const action = String((await jsonBody(req)).action ?? "");
      if (action === "start") return send(res, 200, await ctx.capture.start(scope));
      if (action === "cancel") return send(res, 200, (await ctx.capture.cancel(vm), { ok: true }));
      if (action === "save") return send(res, 200, await ctx.capture.save(vm, admin));
      throw new HttpError(400, "action: start, save or cancel");
    }
    // Filling a field by hand: one sign-in's username, password or both, typed where the owner's
    // cursor is (fill.ts). For whoever holds the handoff, or the owner in a takeover.
    if ((m = path.match(/^\/(handoffs|vms)\/([\w-]+)\/fill$/)) && method === "POST") {
      let scope: { handoff: string } | { vm: string };
      if (m[1] === "handoffs") {
        if (!admin && handoff?.id !== m[2]) throw new HttpError(401, "unauthorized");
        if (!core.getHandoff(m[2])) throw new HttpError(404, "not found");
        scope = { handoff: m[2] };
      } else {
        if (!admin) throw new HttpError(401, "unauthorized");
        if (!core.getVm(m[2])) throw new HttpError(404, "no such desktop");
        scope = { vm: m[2] };
      }
      const b = await jsonBody(req);
      try {
        return send(res, 200, await signin.fill(scope, String(b.entry ?? ""), b.what, b.username, b.password, b.confirm));
      } finally {
        b.username = b.password = undefined;
      }
    }
    if ((m = path.match(/^\/signins\/([\w-]+)(\/cancel)?$/)) && method === (m[2] ? "POST" : "GET")) {
      const row = signin.get(m[1]);
      if (!row || (!admin && (!row.handoff || handoff?.id !== row.handoff))) throw new HttpError(admin ? 404 : 401, admin ? "not found" : "unauthorized");
      return send(res, 200, m[2] ? await signin.cancel(row.id) : row);
    }
    if ((m = path.match(/^\/vault\/sealed\/([\w-]+)$/)) && method === "GET") {
      if (!admin && !handoff) throw new HttpError(401, "unauthorized");
      return send(res, 200, vault.sealedFor(m[1], url.searchParams.get("device") ?? ""));
    }

    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/input$/)) && method === "POST") {
      if (!admin && handoff?.vm !== m[1]) throw new HttpError(401, "unauthorized");
      const vm = core.getVm(m[1]);
      if (!vm) throw new HttpError(404, "no such desktop");
      if (vm.controller !== "human") throw new HttpError(409, "Take over first.");
      const out = await desktop.humanInput(m[1], await jsonBody(req));
      return send(res, 200, { ok: true, ...(out !== "ok" ? { text: out } : {}) });
    }

    if (!admin) throw new HttpError(401, "unauthorized");

    if (path === "/state" && method === "GET") {
      return send(res, 200, {
        vms: await core.listVms(),
        approvals: core.pendingApprovals().map(({ issued_key, ...a }) => a),
        handoffs: core.activeHandoffs().map(({ token_hash, ...h }) => h),
        image: docker.image,
        push: { publicKey: push.publicKey, subscribers: push.count() },
        mcp: { url: `${config.publicUrl}/mcp`, activeKeys: tokens.activeCount(), everUsed: tokens.everUsed() },
        proxies: core.egressNames(),
        budget: await core.budget(),
        sizes: SIZES,
        defaultSize: config.defaultSize,
      });
    }
    if (path === "/vault" && method === "GET") {
      return send(res, 200, {
        devices: vault.devices(),
        entries: vault.entries().map((e) => ({ ...e, site: siteOfEntry(e) })),
        history: vault.history(),
        platforms: Object.entries(PLATFORMS).map(([id, p]) => ({ id, name: p.name, hosts: p.hosts, sites: [...sitesOf({ platform: id, url: null })] })),
        recipes: signin.recipes.list(),
      });
    }
    if ((m = path.match(/^\/vault\/recipes\/([^/]+)$/)) && method === "DELETE") {
      let domain: string;
      try {
        domain = decodeURIComponent(m[1]);
      } catch {
        throw new HttpError(400, "bad domain");
      }
      if (!signin.recipes.forget(domain)) throw new HttpError(404, "not found");
      return send(res, 200, { ok: true });
    }
    if (path === "/vault/devices" && method === "POST") {
      const b = await jsonBody(req);
      return send(res, 200, vault.addDevice(b.name, b.enc_key, b.sign_key));
    }
    if ((m = path.match(/^\/vault\/devices\/([\w-]+)\/approve$/)) && method === "POST") {
      // A box for every sign-in in the vault: thousands after an import.
      const b = await jsonBody(req, 32 * 1024 * 1024);
      vault.approveDevice(m[1], String(b.by ?? ""), String(b.signature ?? ""), b.sealed ?? {});
      return send(res, 200, { ok: true });
    }
    if ((m = path.match(/^\/vault\/devices\/([\w-]+)$/)) && method === "DELETE") {
      vault.removeDevice(m[1]);
      return send(res, 200, { ok: true });
    }
    // Every box of one device in one go, so the app can list usernames and find duplicates.
    if (path === "/vault/sealed" && method === "GET") return send(res, 200, { boxes: vault.sealedAll(url.searchParams.get("device") ?? "") });
    if (path === "/vault/entries" && method === "POST") return send(res, 200, vault.saveEntry(await jsonBody(req)));
    if (path === "/vault/entries/batch" && method === "POST") return send(res, 200, vault.saveBatch(await jsonBody(req)));
    if ((m = path.match(/^\/vault\/entries\/([\w-]+)\/enabled$/)) && method === "POST") {
      vault.setEnabled(m[1], !!(await jsonBody(req)).on);
      return send(res, 200, { ok: true });
    }
    if ((m = path.match(/^\/vault\/entries\/([\w-]+)$/)) && method === "DELETE") {
      vault.deleteEntry(m[1]);
      return send(res, 200, { ok: true });
    }
    if (path === "/egress" && method === "GET") return send(res, 200, core.listEgress());
    if (path === "/egress" && method === "POST") {
      const { name, url, fallback } = await jsonBody(req);
      await core.saveEgress(String(name ?? "").trim(), url ? String(url).trim() : undefined, !!fallback);
      return send(res, 200, { ok: true });
    }
    if ((m = path.match(/^\/egress\/([a-z0-9-]+)$/)) && method === "DELETE") {
      core.deleteEgress(m[1]);
      return send(res, 200, { ok: true });
    }
    if (path === "/tokens" && method === "GET") return send(res, 200, tokens.list());
    if (path === "/tokens" && method === "POST") {
      const { token, row } = tokens.create(String((await jsonBody(req)).name ?? ""));
      // The only time the plaintext leaves the server.
      return send(res, 200, { ...row, token });
    }
    if ((m = path.match(/^\/tokens\/([\w-]+)\/(revoke|rename)$/)) && method === "POST") {
      if (m[2] === "revoke") {
        tokens.revoke(m[1]);
        closeSessionsFor(m[1]);
      } else tokens.rename(m[1], String((await jsonBody(req)).name ?? ""));
      return send(res, 200, { ok: true });
    }
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/keys$/)) && method === "GET") return send(res, 200, core.listKeys(m[1]));
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/keys\/([\w-]+)\/revoke$/)) && method === "POST") {
      core.revokeKey(m[1], m[2]);
      return send(res, 200, { ok: true });
    }
    if (path === "/vms" && method === "POST") {
      const { name, size } = await jsonBody(req);
      const { key: vmKey } = await core.createVm({ sessionId: "ui", label: "you (app)" }, name, size);
      return send(res, 200, { ok: true, key: vmKey });
    }
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/auto-sleep$/)) && method === "POST") {
      if (!core.getVm(m[1])) throw new HttpError(404, "no such desktop");
      const minutes = (await jsonBody(req)).minutes;
      core.setAutoSleep(m[1], minutes == null || minutes === "" ? null : Number(minutes), "you");
      return send(res, 200, { ok: true });
    }
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/rename$/)) && method === "POST") {
      core.renameVm(m[1], String((await jsonBody(req)).name ?? "").trim(), "you");
      return send(res, 200, { ok: true });
    }
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/(start|stop|restart|sleep|wake|takeover|release|delete)$/)) && method === "POST") {
      const [, vm, action] = m;
      if (!core.getVm(vm)) throw new HttpError(404, "no such desktop");
      if (action === "takeover") core.setController(vm, "human", "you");
      else if (action === "release") {
        const captured = (await ctx.capture?.finishFor(vm, true)) ?? null;
        core.setController(vm, "agent", "you");
        await ctx.browser.clearPasswords(vm);
        if (captured) return send(res, 200, { ok: true, captured });
      }
      else if (action === "delete") {
        await ctx.browser.disconnect(vm);
        await core.deleteVm(vm, "you");
      } else {
        await core.power(vm, action as PowerAction, "you");
      }
      return send(res, 200, { ok: true });
    }
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/root$/)) && method === "POST") {
      if (!core.getVm(m[1])) throw new HttpError(404, "no such desktop");
      core.setRoot(m[1], !!(await jsonBody(req)).on, "you");
      return send(res, 200, { ok: true });
    }
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/look$/)) && method === "POST") {
      const b = await jsonBody(req);
      const str = (v: unknown) => (v === undefined ? undefined : String(v ?? ""));
      return send(res, 200, await core.setLook(m[1], { screen: str(b.screen), timezone: str(b.timezone), language: str(b.language) }, "you"));
    }
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/mouse$/)) && method === "POST") {
      const b = await jsonBody(req);
      return send(res, 200, core.setMouse(m[1], b?.reset ? null : (b ?? {}), "you"));
    }
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/size$/)) && method === "POST") {
      return send(res, 200, await core.resizeVm(m[1], String((await jsonBody(req)).size ?? ""), "you"));
    }
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/proxy$/)) && method === "POST") {
      const { proxy, strict } = await jsonBody(req);
      await core.ensureRunning(m[1]);
      await core.applyProxy(m[1], proxy || null, typeof strict === "boolean" ? strict : undefined);
      core.log(m[1], "you", "proxy", `${proxy || "none"}${proxy && core.getVm(m[1])?.proxy_strict ? " (strict)" : ""}`);
      return send(res, 200, { ok: true, egress: proxy ? await core.checkEgress(m[1]) : null });
    }
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/screenshot$/)) && method === "GET") {
      if ((await docker.state(m[1])) !== "running") throw new HttpError(409, "not running");
      return send(res, 200, await desktop.screenshot(m[1]), { "Content-Type": "image/png" });
    }
    if ((m = path.match(/^\/vms\/([a-z0-9_-]+)\/events$/)) && method === "GET") {
      return send(res, 200, core.events(m[1], 100));
    }
    if ((m = path.match(/^\/vms\/([a-z0-9-]+)\/files$/))) {
      const vm = m[1];
      const p = homePath(url.searchParams.get("path"));
      await core.ensureRunning(vm);
      if (method === "GET" && url.searchParams.get("download")) return core.track(vm, () => download(res, vm, p));
      if (method === "GET") {
        const r = await docker.exec(vm, ["sh", "-c", 'mkdir -p "$1" 2>/dev/null; find "$1" -maxdepth 1 -mindepth 1 -printf "%y\\t%s\\t%T@\\t%f\\n"', "sh", p]);
        const entries = r.stdout.toString().trim().split("\n").filter(Boolean).map((l) => {
          const [type, size, mtime, name] = l.split("\t");
          return { name, dir: type === "d", size: Number(size), mtime: Math.round(Number(mtime) * 1000) };
        });
        return send(res, 200, { path: p, entries });
      }
      if (method === "PUT") {
        await core.track(vm, () => docker.putStream(vm, p, limited(req, MAX_UPLOAD)));
        core.log(vm, "you", "uploaded", p);
        return send(res, 200, { ok: true, path: p });
      }
    }
    if ((m = path.match(/^\/approvals\/([\w-]+)\/(approve|deny)$/)) && method === "POST") {
      await core.decideApproval(m[1], m[2] === "approve");
      return send(res, 200, { ok: true });
    }
    if (path === "/push/subscribe" && method === "POST") {
      push.subscribe(await jsonBody(req));
      return send(res, 200, { ok: true });
    }
    if (path === "/push/unsubscribe" && method === "POST") {
      push.unsubscribe((await jsonBody(req)).endpoint);
      return send(res, 200, { ok: true });
    }
    if (path === "/push/test" && method === "POST") {
      await push.send({ title: "Tandesk", body: "Notifications work.", url: "/" });
      return send(res, 200, { ok: true });
    }
    throw new HttpError(404, "not found");
  }

  // ---- signed file links --------------------------------------------------

  /** A desktop file as a download. The headers wait for the first bytes, so a file that can't be read is a 404, not an empty file. */
  async function download(res: ServerResponse, vm: string, path: string, as?: RunAs) {
    const file = await docker.fileStream(vm, path, as);
    await new Promise<void>((ok, fail) => file.once("readable", ok).once("error", fail)).catch((err) => {
      throw new HttpError(404, err.message);
    });
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${encodeURIComponent(path.split("/").pop()!)}"` });
    await new Promise<void>((done) => pipeline(file, res, () => done()));
  }

  async function fileLink(req: IncomingMessage, res: ServerResponse, token: string) {
    const g = verify<{ vm: string; c?: number; path: string; mode: string; as?: RunAs }>(key, "file", token);
    if (!g) throw new HttpError(410, "Link expired or invalid.");
    const vm = core.getVm(g.vm);
    if (!vm || vm.name !== g.vm || vm.created_at !== g.c) throw new HttpError(410, "This desktop was deleted; ask for a new link.");
    // A link made while root was on must not outlive the owner turning root off.
    if (g.as === "root" && !vm.root) throw new HttpError(403, "Root was turned off for this desktop; ask for a new link.");
    await core.ensureRunning(g.vm);
    if (req.method === "GET" && g.mode === "download") return core.track(g.vm, () => download(res, g.vm, g.path, g.as));
    if (req.method === "PUT" && g.mode === "upload") {
      const bytes = await core.track(g.vm, () => docker.putStream(g.vm, g.path, limited(req, MAX_UPLOAD), 0o644, g.as));
      core.log(g.vm, "file link", "uploaded", g.path);
      return send(res, 200, { ok: true, path: g.path, bytes });
    }
    throw new HttpError(405, `This link is for ${g.mode}.`);
  }

  // ---- request routing ----------------------------------------------------

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname;
    let m: RegExpMatchArray | null;

    if (p === "/healthz") return send(res, 200, { ok: true, image: docker.image.state });
    // 308 keeps the method and body, so MCP POSTs to an old hostname still land.
    if (config.legacyHosts.has((req.headers.host ?? "").split(":")[0].toLowerCase())) {
      return send(res, 308, "", { Location: `${config.publicUrl}${req.url ?? "/"}` });
    }
    if (p === "/mcp") return handleMcp(req, res);
    if ((m = p.match(/^\/mcp\/([\w-]+)$/))) return handleMcp(req, res, m[1]);
    if (p.startsWith("/api/")) return api(req, res, url);
    if ((m = p.match(/^\/files\/([\w.-]+)$/))) return fileLink(req, res, m[1]);
    if ((m = p.match(/^\/h\/([\w-]+)$/))) {
      // HEAD only checks that the link still opens (an agent before sending it, a link preview); GET redeems it.
      if (req.method === "HEAD") return send(res, core.peekHandoff(m[1]) ? 200 : 410, "");
      const h = core.redeemHandoff(m[1]);
      if (!h) {
        // Already redeemed: fine if this browser holds the cookie for it (a reload), else gone.
        const g = handoffGrant(req);
        if (g) return send(res, 302, "", { Location: `/handoff.html?id=${g.id}` });
        return send(res, 410, "This link was already used or has expired. Ask Claude for a new one, or open the Tandesk app.");
      }
      setCookie(res, HANDOFF_COOKIE, sign(key, "handoff", { id: h.id, vm: h.vm }, 2 * 3600), 2 * 3600);
      return send(res, 302, "", { Location: `/handoff.html?id=${h.id}` });
    }
    if (p.startsWith("/vendor/novnc/")) {
      const f = staticFrom(NOVNC_DIR, p.slice("/vendor/novnc/".length));
      return f ? serveFile(res, f, "public, max-age=86400") : send(res, 404, "not found");
    }
    const f = staticFrom(UI_DIR, p === "/" ? "index.html" : p.slice(1));
    if (f) return serveFile(res, f);
    return send(res, 404, "not found");
  }

  /**
   * Sent with every response. The app and noVNC are same-origin files with no inline script, so
   * the policy allows nothing else: text from Claude that reached the page unescaped could not run.
   * No referrer, because handoff, file-link and /mcp/<key> URLs carry their secret in the path.
   */
  function securityHeaders(req: IncomingMessage, res: ServerResponse) {
    const host = /^[\w.:[\]-]+$/.test(req.headers.host ?? "") ? req.headers.host! : "";
    const live = host ? ` ws://${host} wss://${host}` : "";
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'${live}; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (config.secureCookies) res.setHeader("Strict-Transport-Security", "max-age=31536000");
  }

  const server = createServer((req, res) => {
    securityHeaders(req, res);
    route(req, res).catch((err) => {
      const status = err instanceof HttpError ? err.status : err instanceof UserError ? 400 : 500;
      if (status === 500) console.error("[http]", err);
      if (!res.headersSent) send(res, status, { error: err.message ?? String(err) });
      else res.end();
    });
  });

  // ---- VNC over WebSocket -------------------------------------------------

  server.on("upgrade", async (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://x");
    const m = url.pathname.match(/^\/api\/vms\/([a-z0-9-]+)\/vnc$/);
    const origin = req.headers.origin;
    const sameOrigin = !origin || origin === config.publicUrl || origin === `http://${req.headers.host}` || origin === `https://${req.headers.host}`;
    const admin = isAdmin(req);
    const guest = admin ? null : handoffGrant(req);
    const allowed = m && sameOrigin && (admin || guest?.vm === m[1]);
    if (!m || !allowed || !core.getVm(m[1])) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    const vm = m[1];
    try {
      // The owner's live view only watches: reconnecting must not undo Stop or Sleep, so it gets
      // a refusal and offers Start/Wake. A handoff link is Claude asking for a human: it starts it.
      if (!admin) await core.ensureRunning(vm);
      else if ((await docker.state(vm)) !== "running") {
        socket.end("HTTP/1.1 409 Conflict\r\n\r\n");
        return;
      }
      const pipe = await docker.bridge(vm, 5900);
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        core.viewerOpened(vm);
        if (guest) guests.set(ws, guest.id);
        ws.on("message", (data: Buffer) => pipe.write(data));
        pipe.on("data", (b: Buffer) => ws.readyState === ws.OPEN && ws.send(b));
        const close = () => {
          pipe.destroy();
          ws.close();
        };
        pipe.on("end", close).on("error", close);
        ws.on("close", () => {
          pipe.destroy();
          guests.delete(ws);
          core.viewerClosed(vm);
        });
      });
    } catch (err) {
      console.warn("[vnc]", err);
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    }
  });

  return server;
}
