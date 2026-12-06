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
  return { name: u.hostname, loginUrl: u.href, hosts: [u.hostname], site: siteOf(u.hostname), signedIn: { formGone: true } };
}

/** The registrable domain of a host ("login.example.co.uk" is on "example.co.uk"); an IP or a bare name stays as it is. */
export function siteOf(host: string): string {
  return getDomain(host, { allowPrivateDomains: true }) ?? host.toLowerCase();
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

  /**
   * Save (or replace) an entry. It must come sealed for exactly the approved devices, so no
   * device that is waiting for approval, or was removed, can ever open it.
   */
  function saveEntry(input: { id?: string; platform?: string; label?: string; url?: string | null; sealed?: Record<string, unknown> }) {
    const platform = String(input.platform ?? "");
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
    }
    const label = String(input.label ?? "").trim().slice(0, 60) || (PLATFORMS[platform]?.name ?? new URL(url!).hostname);
    const devs = approved();
    const sealed = input.sealed ?? {};
    if (!devs.length) throw new UserError("Set up this device for the vault first.");
    if (Object.keys(sealed).length !== devs.length || devs.some((d) => !(d.id in sealed))) throw new UserError("Seal the entry for every approved device (the device list changed; reload).");
    const boxes = devs.map((d) => [d.id, sealedBox(sealed[d.id])] as const);
    // The browser picks a new entry's id: the sealed boxes are bound to it before the server sees them.
    if (!/^ent_[\w-]{8,40}$/.test(String(input.id ?? ""))) throw new UserError("Bad entry id.");
    const id = String(input.id);
    const old = entry(id);
    if (old && (old.platform !== platform || old.url !== url)) throw new UserError("An entry's platform and address can't change; add a new one.");
    db.raw.exec("BEGIN");
    try {
      if (old) db.run("UPDATE vault_entries SET label = ?, updated_at = ? WHERE id = ?", label, now(), id);
      else db.run("INSERT INTO vault_entries (id, platform, label, url, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)", id, platform, label, url, now(), now());
      db.run("DELETE FROM vault_sealed WHERE entry = ?", id);
      for (const [d, box] of boxes) db.run("INSERT INTO vault_sealed (entry, device, box) VALUES (?, ?, ?)", id, d, box);
      db.raw.exec("COMMIT");
    } catch (err) {
      db.raw.exec("ROLLBACK");
      throw err;
    }
    return entry(id)!;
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

  const history = (limit = 30) => db.all<SignInRow>("SELECT * FROM signins ORDER BY started_at DESC LIMIT ?", limit);

  return { device, devices, addDevice, approveDevice, removeDevice, entry, entries, saveEntry, setEnabled, deleteEntry, sealedFor, history };
}

export type Vault = ReturnType<typeof createVault>;
