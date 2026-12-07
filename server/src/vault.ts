// The sign-in vault: passwords encrypted in the owner's browsers for their devices' keys, and the
// sites Tandesk knows how to sign in to. The server keeps only ciphertext it cannot open: each
// entry is sealed once per approved device (ECDH P-256 + HKDF + AES-GCM, done in ui/vault.js),
// and a device's private keys never leave its browser (WebCrypto, non-extractable).
import { createPublicKey, verify as verifySig } from "node:crypto";
import { getDomain } from "tldts";
import { randomToken } from "./crypto.ts";
import type { Db } from "./db.ts";
import { UserError } from "./core.ts";

/**
 * How Tandesk signs in to one site. A password of a built-in platform is only ever typed on its
 * `hosts` (https only); one of any other site on the https hosts of its registrable domain, its
 * `site`, as its sign-in may move between them (from www.example.cz to login.example.cz, say).
 * `signedIn` says how success shows for the built-in steps: a cookie being set, or the tab leaving
 * the login hosts. Other sites follow learned steps, which watch for success themselves.
 */
export type Platform = {
  name: string;
  loginUrl: string;
  hosts: string[];
  site?: string;
  signedIn: { cookie: { url: string; name: string } } | { leaves: true } | { formGone: true };
};

export const PLATFORMS: Record<string, Platform> = {
  google: { name: "Google", loginUrl: "https://accounts.google.com/ServiceLogin", hosts: ["accounts.google.com"], signedIn: { leaves: true } },
  instagram: { name: "Instagram", loginUrl: "https://www.instagram.com/accounts/login/", hosts: ["www.instagram.com"], signedIn: { cookie: { url: "https://www.instagram.com", name: "sessionid" } } },
  lidl: { name: "Lidl", loginUrl: "https://www.lidl.cz/user-api/login?step=login&redirect=/", hosts: ["accounts.lidl.com"], signedIn: { leaves: true } },
};

/** The platform an entry signs in with: a known one, or "other" with the entry's own https login URL. */
export function platformOf(entry: { platform: string; url: string | null }): Platform {
  const known = PLATFORMS[entry.platform];
  if (known) return known;
  const u = new URL(entry.url ?? "");
  return { name: u.hostname, loginUrl: startPage(u), hosts: [u.hostname], site: siteOf(u.hostname), signedIn: { formGone: true } };
}

/** Words in a page's path that make it a page for resetting a password, whatever else it says. */
const RESET = /forgot|reset|recover|zapomen|obnov/;
const PASSWORD = /password|passwort|kennwort|hesl|pwd/;
const SETS_IT = /change|new|set|update|expire|zm[eě]n|nov[eé]|neu|[aä]e?nder/;
/** Words for registering or confirming something, unless the path's last part signs in ("login-or-register"). */
const ERRAND = /regist|sign[-_]?up|activat|aktivac|verif|confirm|potvr|invit|pozv[aá]n/;
const SIGN_IN = /log-?[io]n|sign-?in|p[rř]ihl[aá]s|anmeld/;

/**
 * Where a sign-in to another site starts: the saved page, unless that is a page for setting,
 * changing or resetting a password, registering or confirming something. Password managers keep
 * the page a password was last saved on, often a password change (with a one-time token in its
 * path), and such a page asks for a new password. The sign-in starts on that host's front page then.
 */
export function startPage(u: URL): string {
  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {}
  path = path.toLowerCase();
  const last = path.replace(/\/+$/, "").split("/").pop() ?? "";
  const errand = RESET.test(path) || (PASSWORD.test(path) && SETS_IT.test(path)) || (ERRAND.test(path) && !SIGN_IN.test(last));
  return errand ? `${u.origin}/` : u.href;
}

/** The registrable domain of a host ("login.example.co.uk" is on "example.co.uk"); an IP or a bare name stays as it is. */
export function siteOf(host: string): string {
  return getDomain(host, { allowPrivateDomains: true }) ?? host.toLowerCase();
}

/** The registrable domains an entry signs in on: its hosts' and its sign-in page's. */
export function sitesOf(e: { platform: string; url: string | null }): Set<string> {
  try {
    const p = platformOf(e);
    return new Set([...p.hosts, new URL(p.loginUrl).hostname].map(siteOf).concat(p.site ?? []));
  } catch {
    return new Set<string>();
  }
}

/** The site an entry is listed under in the app: its sign-in page's registrable domain. */
export function siteOfEntry(e: { platform: string; url: string | null }): string {
  try {
    return siteOf(new URL(platformOf(e).loginUrl).hostname);
  } catch {
    return "";
  }
}

/** Is `url` on one of the platform's own login hosts, over https? An attempt reuses a tab that is. */
export function startsOn(platform: Platform, url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && platform.hosts.includes(u.hostname);
  } catch {
    return false;
  }
}

/** May a password of this platform be typed on a page at `url`? Https only, on its hosts or its site. */
export function mayTypeOn(platform: Platform, url: string): boolean {
  if (startsOn(platform, url)) return true;
  try {
    const u = new URL(url);
    return !!platform.site && u.protocol === "https:" && siteOf(u.hostname) === platform.site;
  } catch {
    return false;
  }
}

/**
 * Is `url` the saved sign-in page itself: https, the same host and the same path (any query or hash)?
 * A learned sign-in reuses the owner's tab only then; any other page of the site gets a new tab.
 */
export function onLoginPage(platform: Platform, url: string): boolean {
  try {
    const u = new URL(url);
    const login = new URL(platform.loginUrl);
    const path = (p: string) => p.replace(/\/+$/, "") || "/";
    return u.protocol === "https:" && u.hostname === login.hostname && path(u.pathname) === path(login.pathname);
  } catch {
    return false;
  }
}

export type DeviceRow = { id: string; name: string; enc_key: string; sign_key: string; status: "pending" | "approved"; created_at: number; approved_at: number | null; last_used_at: number | null };
export type EntryRow = { id: string; platform: string; label: string; url: string | null; enabled: number; created_at: number; updated_at: number };
export type SignInRow = { id: string; vm: string; handoff: string; entry: string | null; label: string; status: "running" | "signed_in" | "submitted" | "failed" | "cancelled"; step: string; started_at: number; ended_at: number | null };

const MAX_SEALED = 4096;
const MAX_URL = 2048;
/** Enough for a big password export; an import saves at most MAX_BATCH per request. */
const MAX_ENTRIES = 5000;
const MAX_BATCH = 200;

/** A public key as the browser exported it (JWK, P-256), checked to be exactly that. */
function publicJwk(v: unknown, what: string): string {
  const k = v as Record<string, unknown> | null;
  if (!k || k.kty !== "EC" || k.crv !== "P-256" || typeof k.x !== "string" || typeof k.y !== "string" || "d" in k) throw new UserError(`Bad ${what} key.`);
  const jwk = { kty: "EC", crv: "P-256", x: k.x, y: k.y };
  try {
    createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    throw new UserError(`Bad ${what} key.`);
  }
  return JSON.stringify(jwk);
}

/** A sealed box from ui/vault.js: {v, epk, iv, ct}. The server only checks its shape and size. */
function sealedBox(v: unknown): string {
  const s = v as Record<string, unknown> | null;
  const b64 = (x: unknown) => typeof x === "string" && /^[A-Za-z0-9_-]+$/.test(x);
  if (!s || s.v !== 1 || !b64(s.iv) || !b64(s.ct)) throw new UserError("Bad sealed value.");
  const out = JSON.stringify({ v: 1, epk: JSON.parse(publicJwk(s.epk, "ephemeral")), iv: s.iv, ct: s.ct });
  if (out.length > MAX_SEALED) throw new UserError("Sealed value too large.");
  return out;
}

/** What an approving device signs: binds the approval to the new device's keys. */
export const approvalMessage = (d: Pick<DeviceRow, "id" | "enc_key" | "sign_key">) => `tandesk-vault-approve:v1:${d.id}:${d.enc_key}:${d.sign_key}`;

export function createVault(db: Db) {
  const now = () => Date.now();
  const device = (id: string) => db.get<DeviceRow>("SELECT * FROM vault_devices WHERE id = ?", id);
  const entry = (id: string) => db.get<EntryRow>("SELECT * FROM vault_entries WHERE id = ?", id);
  const approved = () => db.all<DeviceRow>("SELECT * FROM vault_devices WHERE status = 'approved' ORDER BY created_at");

  const shown = (d: DeviceRow) => ({ ...d, enc_key: JSON.parse(d.enc_key), sign_key: JSON.parse(d.sign_key) });
  const devices = () => db.all<DeviceRow>("SELECT * FROM vault_devices ORDER BY created_at").map(shown);

  /** A browser sets itself up. The very first device is trusted at once; later ones wait for an approved device. */
  function addDevice(name: string, encKey: unknown, signKey: unknown) {
    const n = String(name ?? "").trim().slice(0, 60);
    if (!n) throw new UserError("Name the device.");
    const id = `dev_${randomToken(9)}`;
    const first = approved().length === 0;
    db.run(
      "INSERT INTO vault_devices (id, name, enc_key, sign_key, status, created_at, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id, n, publicJwk(encKey, "encryption"), publicJwk(signKey, "signing"), first ? "approved" : "pending", now(), first ? now() : null,
    );
    return shown(device(id)!);
  }

  /**
   * An approved device lets a new one in: it signs the new device's keys with its own signing key
   * and hands over every entry sealed for the new device. Knowing the app password is not enough
   * to add a device that can read passwords saved later.
   */
  function approveDevice(id: string, by: string, signature: string, sealed: Record<string, unknown>) {
    const d = device(id);
    if (!d || d.status !== "pending") throw new UserError("No such pending device.");
    const approver = device(by);
    if (!approver || approver.status !== "approved") throw new UserError("Approve from a device that already has vault access.");
    const key = createPublicKey({ key: JSON.parse(approver.sign_key), format: "jwk" });
    let ok = false;
    try {
      ok = verifySig("sha256", Buffer.from(approvalMessage(d)), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(String(signature ?? ""), "base64url"));
    } catch {
      ok = false;
    }
    if (!ok) throw new UserError("The approval signature does not match the approving device.");
    const boxes = Object.entries(sealed ?? {}).map(([e, v]) => [e, sealedBox(v)] as const);
    const ids = new Set(boxes.map(([e]) => e));
    for (const e of db.all<{ id: string }>("SELECT id FROM vault_entries")) if (!ids.has(e.id)) throw new UserError("Seal every entry for the new device.");
    db.raw.exec("BEGIN");
    try {
      for (const [e, box] of boxes) if (entry(e)) db.run("INSERT OR REPLACE INTO vault_sealed (entry, device, box) VALUES (?, ?, ?)", e, id, box);
      db.run("UPDATE vault_devices SET status = 'approved', approved_at = ? WHERE id = ?", now(), id);
      db.raw.exec("COMMIT");
    } catch (err) {
      db.raw.exec("ROLLBACK");
      throw err;
    }
  }

  function removeDevice(id: string) {
    if (Number(db.run("DELETE FROM vault_devices WHERE id = ?", id).changes) !== 1) throw new UserError("No such device.");
  }

  const entries = () => db.all<EntryRow>("SELECT * FROM vault_entries ORDER BY platform, label");
  const count = () => Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM vault_entries")!.n);

  function inTransaction<T>(fn: () => T): T {
    db.raw.exec("BEGIN");
    try {
      const out = fn();
      db.raw.exec("COMMIT");
      return out;
    } catch (err) {
      db.raw.exec("ROLLBACK");
      throw err;
    }
  }

  type EntryInput = { id?: string; platform?: string; label?: string; url?: string | null; enabled?: boolean; sealed?: Record<string, unknown> };

  /**
   * Checks an entry before it is saved. It must come sealed for exactly the approved devices, so no
   * device that is waiting for approval, or was removed, can ever open it.
   */
  function prepare(input: EntryInput, devs: DeviceRow[]) {
    const platform = String(input?.platform ?? "");
    if (platform !== "other" && !PLATFORMS[platform]) throw new UserError("Unknown platform.");
    let url: string | null = null;
    if (platform === "other") {
      try {
        const u = new URL(String(input.url ?? ""));
        if (u.protocol !== "https:") throw new Error();
        url = u.href;
      } catch {
        throw new UserError("The sign-in page must be an https:// address.");
      }
      if (url.length > MAX_URL) throw new UserError("The sign-in page's address is too long.");
    }
    const label = String(input.label ?? "").trim().slice(0, 60) || (PLATFORMS[platform]?.name ?? new URL(url!).hostname);
    const sealed = input.sealed ?? {};
    if (!devs.length) throw new UserError("Set up this device for the vault first.");
    if (Object.keys(sealed).length !== devs.length || devs.some((d) => !(d.id in sealed))) throw new UserError("Seal the entry for every approved device (the device list changed; reload).");
    const boxes = devs.map((d) => [d.id, sealedBox(sealed[d.id])] as const);
    // The browser picks a new entry's id: the sealed boxes are bound to it before the server sees them.
    if (!/^ent_[\w-]{8,40}$/.test(String(input.id ?? ""))) throw new UserError("Bad entry id.");
    const id = String(input.id);
    const old = entry(id);
    if (old && (old.platform !== platform || old.url !== url)) throw new UserError("An entry's platform and address can't change; add a new one.");
    return { id, platform, url, label, boxes, old, enabled: input.enabled === false ? 0 : 1 };
  }

  function write(p: ReturnType<typeof prepare>) {
    if (p.old) db.run("UPDATE vault_entries SET label = ?, updated_at = ? WHERE id = ?", p.label, now(), p.id);
    else db.run("INSERT INTO vault_entries (id, platform, label, url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", p.id, p.platform, p.label, p.url, p.enabled, now(), now());
    db.run("DELETE FROM vault_sealed WHERE entry = ?", p.id);
    for (const [d, box] of p.boxes) db.run("INSERT INTO vault_sealed (entry, device, box) VALUES (?, ?, ?)", p.id, d, box);
  }

  /** Save (or replace) one entry. */
  function saveEntry(input: EntryInput) {
    const p = prepare(input, approved());
    if (!p.old && count() >= MAX_ENTRIES) throw new UserError(`The vault holds at most ${MAX_ENTRIES} sign-ins.`);
    inTransaction(() => write(p));
    return entry(p.id)!;
  }

  /**
   * Many changes at once, all or none: an import, a bulk delete, or an edit that moves a sign-in to
   * another address (a new entry, the old one deleted). An entry that is already gone is no error.
   */
  function saveBatch(input: { save?: unknown; delete?: unknown }) {
    const save = input?.save ?? [];
    const del = input?.delete ?? [];
    if (!Array.isArray(save) || !Array.isArray(del) || del.some((id) => typeof id !== "string")) throw new UserError("Bad batch.");
    if (save.length > MAX_BATCH || del.length > MAX_ENTRIES) throw new UserError(`At most ${MAX_BATCH} entries to save at a time.`);
    const devs = save.length ? approved() : [];
    const prepared = save.map((s: EntryInput, i: number) => {
      try {
        return prepare(s, devs);
      } catch (err) {
        if (!(err instanceof UserError)) throw err;
        const name = String(s?.label ?? "").trim().slice(0, 60);
        throw new UserError(`${name || `Entry ${i + 1}`}: ${err.message}`);
      }
    });
    const ids = new Set(prepared.map((p) => p.id));
    if (ids.size !== prepared.length) throw new UserError("The same entry twice in one batch.");
    const gone = new Set<string>(del);
    if ([...gone].some((id) => ids.has(id))) throw new UserError("An entry can't be saved and deleted at once.");
    const added = prepared.filter((p) => !p.old).length;
    const removed = [...gone].filter((id) => entry(id)).length;
    if (added && count() + added - removed > MAX_ENTRIES) throw new UserError(`The vault holds at most ${MAX_ENTRIES} sign-ins.`);
    return inTransaction(() => {
      for (const p of prepared) write(p);
      let deleted = 0;
      for (const id of gone) deleted += Number(db.run("DELETE FROM vault_entries WHERE id = ?", id).changes);
      return { saved: prepared.length, deleted };
    });
  }

  function setEnabled(id: string, on: boolean) {
    if (Number(db.run("UPDATE vault_entries SET enabled = ?, updated_at = ? WHERE id = ?", on ? 1 : 0, now(), id).changes) !== 1) throw new UserError("No such entry.");
  }

  function deleteEntry(id: string) {
    if (Number(db.run("DELETE FROM vault_entries WHERE id = ?", id).changes) !== 1) throw new UserError("No such entry.");
  }

  /** One entry's box for one device: still ciphertext, only that device's key opens it. */
  function sealedFor(entryId: string, deviceId: string) {
    const row = db.get<{ box: string }>("SELECT box FROM vault_sealed WHERE entry = ? AND device = ?", entryId, deviceId);
    if (!row) throw new UserError("This device has no copy of that password. Approve it from a device that has, or save the password again.");
    db.run("UPDATE vault_devices SET last_used_at = ? WHERE id = ?", now(), deviceId);
    return JSON.parse(row.box);
  }

  /** All of one device's boxes by entry id: still ciphertext, for that device to list its sign-ins. */
  function sealedAll(deviceId: string) {
    if (!device(deviceId)) throw new UserError("No such device.");
    const rows = db.all<{ entry: string; box: string }>("SELECT entry, box FROM vault_sealed WHERE device = ?", deviceId);
    db.run("UPDATE vault_devices SET last_used_at = ? WHERE id = ?", now(), deviceId);
    return Object.fromEntries(rows.map((r) => [r.entry, JSON.parse(r.box)]));
  }

  const history = (limit = 30) => db.all<SignInRow>("SELECT * FROM signins ORDER BY started_at DESC LIMIT ?", limit);

  return { device, devices, addDevice, approveDevice, removeDevice, entry, entries, saveEntry, saveBatch, setEnabled, deleteEntry, sealedFor, sealedAll, history };
}

export type Vault = ReturnType<typeof createVault>;
