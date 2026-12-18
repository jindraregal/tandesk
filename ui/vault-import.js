// Importing a password export, in the browser. The file is read, and each sign-in sealed, on this
// device: the server gets each sign-in's address and a name made from it, the username and password
// only sealed, and nothing else from the file (no notes, no other columns). No DOM here, so the tests
// run it in Node.
import { b64u, seal } from "./vault-crypto.js";

const enc = new TextEncoder();
/** Username and password together, in bytes: what still seals into a box the server accepts. */
const MAX_SECRET = 2000;
const MAX_URL = 2048;
/** Addresses a desktop can't reach: IP literals, single names and local network domains. */
const LOCAL = /^(localhost|[\d.]+|\[[\da-f:.]+\])$|\.(local|lan|home|internal|localdomain|home\.arpa)$|^[^.]+$/i;

/** A new entry's id; its boxes are bound to it before the server sees them. */
export const newId = () => `ent_${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 16)}`;

/** Fingerprints passwords to compare them on this page: salted per page, never sent anywhere. */
export function makePrint() {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return async (password) => {
    const p = enc.encode(String(password ?? ""));
    const data = new Uint8Array(salt.length + p.length);
    data.set(salt);
    data.set(p, salt.length);
    const h = await crypto.subtle.digest("SHA-256", data);
    data.fill(0);
    p.fill(0);
    return b64u(h);
  };
}

// ---- reading the file -----------------------------------------------------------

/** The header line's delimiter: comma (Chrome), semicolon or tab, whichever it has most of. */
function delimiter(s) {
  const n = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false;
  for (const c of s) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === "\n" || c === "\r")) break;
    else if (!quoted && c in n) n[c]++;
  }
  return n[";"] > n[","] && n[";"] >= n["\t"] ? ";" : n["\t"] > n[","] ? "\t" : ",";
}

/** CSV as in RFC 4180: "" for a quote and line breaks inside quoted values, CRLF or LF. Empty lines are dropped. */
export function parseCsv(text) {
  let s = String(text ?? "");
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  const delim = delimiter(s);
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let atStart = true;
  const endRow = () => {
    row.push(field);
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
    field = "";
    atStart = true;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (s[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && atStart) {
      quoted = true;
      atStart = false;
    } else if (c === delim) {
      row.push(field);
      field = "";
      atStart = true;
    } else if (c === "\r" || c === "\n") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      endRow();
    } else {
      field += c;
      atStart = false;
    }
  }
  if (quoted) throw new Error("The file ends inside a quoted value. Export the passwords again.");
  if (field !== "" || row.length) endRow();
  return rows;
}

const COLUMNS = {
  url: ["url", "website", "login_uri", "login uri", "web site"],
  username: ["username", "login_username", "login", "user name", "user"],
  password: ["password", "login_password"],
  note: ["note", "notes", "extra", "comments"],
};

/**
 * The sign-ins in a password export: Chrome's (name,url,username,password,note) or another CSV with
 * url, username and password columns. Usernames and passwords stay exactly as written.
 */
export function readExport(text) {
  const rows = parseCsv(text);
  if (!rows.length) throw new Error("The file is empty.");
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = (names) => names.map((n) => head.indexOf(n)).find((i) => i >= 0) ?? -1;
  const at = { url: col(COLUMNS.url), username: col(COLUMNS.username), password: col(COLUMNS.password), note: col(COLUMNS.note) };
  if (at.url < 0 || at.username < 0 || at.password < 0) throw new Error("That isn't a password export: it needs url, username and password columns.");
  return rows.slice(1).map((r) => ({ url: (r[at.url] ?? "").trim(), username: r[at.username] ?? "", password: r[at.password] ?? "", note: at.note >= 0 ? (r[at.note] ?? "") : "" }));
}

/**
 * Where a row signs in: a built-in platform when its address is on one of the platform's sites,
 * else the page itself, kept as scheme, host and path. User info, query and fragment go: they can
 * carry e-mail addresses and tokens, and the server keeps the address in plaintext.
 */
export function target(raw, platforms) {
  const s = String(raw ?? "").trim();
  let u;
  try {
    u = new URL(s);
  } catch {
    return { skip: "invalid", host: s.slice(0, 60) };
  }
  // Chrome keeps Android apps' sign-ins as android://<key>@<package>/.
  if (u.protocol === "android:") return { skip: "app", host: u.hostname || /@([^/?#]+)/.exec(s)?.[1] || "app" };
  if (u.protocol === "http:") return { skip: "insecure", host: u.hostname };
  if (u.protocol !== "https:" || !u.hostname) return { skip: "invalid", host: s.slice(0, 60) };
  const host = u.hostname;
  if (LOCAL.test(host)) return { skip: "local", host };
  const p = platforms.find((p) => (p.sites ?? []).some((site) => host === site || host.endsWith(`.${site}`)));
  if (p) return { platform: p.id, url: null, host, label: p.name };
  u.username = "";
  u.password = "";
  u.search = "";
  u.hash = "";
  if (u.href.length > MAX_URL) return { skip: "invalid", host };
  return { platform: "other", url: u.href, host, label: host.replace(/^www\./, "").slice(0, 60) };
}

const account = (username, print) => `${String(username ?? "").trim().toLowerCase()}\n${print}`;
const under = (host, site) => !!site && (host === site || host.endsWith(`.${site}`));

/**
 * What importing `rows` would do. `known`: the vault's sign-ins as this device reads them
 * ({platform, site, username, print}). A row with the same account and password as one of those on
 * its site, or as an earlier row on its host, is left out (`same`), and so are rows the desktop
 * can't use (`skipped`, the hosts by reason). Notes are counted, never imported.
 */
export async function planImport(rows, { platforms, known = [], print }) {
  const add = [];
  const skipped = { app: [], insecure: [], local: [], invalid: [], empty: [], long: [] };
  let same = 0;
  let notes = 0;
  const have = new Map();
  for (const k of known) {
    const key = account(k.username, k.print);
    have.set(key, [...(have.get(key) ?? []), k]);
  }
  const seen = new Set();
  for (const r of rows) {
    if (String(r.note ?? "").trim()) notes++;
    const t = target(r.url, platforms);
    if (t.skip) {
      skipped[t.skip].push(t.host);
      continue;
    }
    if (!r.password) {
      skipped.empty.push(t.host);
      continue;
    }
    if (enc.encode(JSON.stringify({ u: r.username, p: r.password })).length > MAX_SECRET) {
      skipped.long.push(t.host);
      continue;
    }
    const key = account(r.username, await print(r.password));
    const here = `${t.platform}\n${t.platform === "other" ? t.host : ""}\n${key}`;
    const known = (have.get(key) ?? []).some((k) => k.platform === t.platform && (t.platform !== "other" || under(t.host, k.site)));
    if (known || seen.has(here)) {
      same++;
      continue;
    }
    seen.add(here);
    add.push({ platform: t.platform, url: t.url, label: t.label, host: t.host, username: r.username, password: r.password });
  }
  return { add, same, skipped, notes };
}

/**
 * Seals each new sign-in for every approved device and saves them in batches, each all or nothing.
 * `onProgress(saved, total)` follows along. When a batch fails, the error carries `saved`: those
 * before it stay, and importing the same file again adds only the rest.
 */
export async function saveImport(add, { devices, call, onProgress }) {
  if (!devices.length) throw new Error("Set up this device for the vault first.");
  // A box is about 3 kB at most; the server takes 1 MB and 200 entries a request.
  const per = Math.max(1, Math.min(100, Math.floor(700_000 / (devices.length * 3000 + 2400))));
  let saved = 0;
  try {
    for (let i = 0; i < add.length; i += per) {
      const save = [];
      for (const a of add.slice(i, i + per)) {
        const entry = { id: newId(), platform: a.platform, url: a.url };
        const sealed = {};
        for (const d of devices) sealed[d.id] = await seal(entry, d, { username: a.username, password: a.password });
        save.push({ ...entry, label: a.label, sealed });
      }
      await call("/vault/entries/batch", { method: "POST", body: { save } });
      saved += save.length;
      onProgress?.(saved, add.length);
    }
  } catch (err) {
    err.saved = saved;
    throw err;
  }
  return saved;
}

// ---- tidying up -------------------------------------------------------------------

/** The account a sign-in is for: its site and username, or the sign-in alone while its username isn't read. */
export function accountOf(e, username) {
  const u = String(username(e) ?? "").trim().toLowerCase();
  return u ? `${e.site ?? ""}\n${u}` : `#${e.id}`;
}

/**
 * One sign-in per account, for lists to pick from: of several saved for the same site and username,
 * the one changed last, in the place of the first. The rest stay until tidied up under Sign-ins.
 */
export function oneEach(entries, username) {
  const best = new Map();
  for (const e of entries) {
    const k = accountOf(e, username);
    const b = best.get(k);
    if (!b || e.updated_at > b.updated_at) best.set(k, e);
  }
  const out = [];
  for (const e of entries) {
    const b = best.get(accountOf(e, username));
    if (b && !out.includes(b)) out.push(b);
  }
  return out;
}

/**
 * Sign-ins for the same account on the same site, as groups. `items`: {id, platform, url, site,
 * created_at, username, print}; those this device can't open (no print) are left out. In each group
 * one stays (a built-in platform's, else the oldest); `copies` are the others with its password,
 * safe to delete, and `differ` says some other one has a different password.
 */
export function duplicates(items) {
  const groups = new Map();
  for (const it of items) {
    if (!it.print) continue;
    const key = `${it.site}\n${String(it.username ?? "").trim().toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), it]);
  }
  const out = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => Number(a.platform === "other") - Number(b.platform === "other") || a.created_at - b.created_at || (a.url ?? "").length - (b.url ?? "").length || (a.id < b.id ? -1 : 1));
    const [keep, ...others] = list;
    out.push({ site: keep.site, username: keep.username, keep, others, copies: others.filter((o) => o.print === keep.print), differ: others.some((o) => o.print !== keep.print) });
  }
  return out;
}
