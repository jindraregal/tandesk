// Importing a password export: the CSV is read and sealed in the browser (ui/vault-import.js, run
// here in Node), and only sealed boxes, addresses and names made from them reach the server. Also the
// batch and bulk routes the import and the clean-up use, what a handoff link alone may see, and who
// may fill a field by hand.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { createCore } from "../src/core.ts";
import { openDb } from "../src/db.ts";
import { createHttp } from "../src/http.ts";
import { createPush } from "../src/push.ts";
import { createTokens } from "../src/tokens.ts";
import { createSignIn } from "../src/signin.ts";
import { createVault, PLATFORMS, sitesOf } from "../src/vault.ts";
// @ts-ignore: plain browser module, no types
import * as vc from "../../ui/vault-crypto.js";
// @ts-ignore: plain browser module, no types
import * as vi from "../../ui/vault-import.js";

const PASSWORD = "owner password";
const closers: (() => void)[] = [];
after(() => closers.forEach((close) => close()));

/** The platforms as GET /api/vault lists them. */
const platforms = Object.entries(PLATFORMS).map(([id, p]) => ({ id, name: p.name, sites: [...sitesOf({ platform: id, url: null })] }));

test("CSV: quotes, line breaks and quotes inside them, CRLF, a BOM, other delimiters", () => {
  const csv = '\ufeffname,url,username,password,note\r\nexample.com,https://example.com/login,"alice, a.","pa""ss\nword",\r\n\r\nb,https://b.example/,bob,x,"multi\r\nline note"\r\n';
  assert.deepEqual(vi.parseCsv(csv), [
    ["name", "url", "username", "password", "note"],
    ["example.com", "https://example.com/login", "alice, a.", 'pa"ss\nword', ""],
    ["b", "https://b.example/", "bob", "x", "multi\r\nline note"],
  ]);
  assert.deepEqual(vi.parseCsv("url;username;password\nhttps://a.example/;u;p;"), [["url", "username", "password"], ["https://a.example/", "u", "p", ""]]);
  assert.deepEqual(vi.parseCsv("url\tusername\tpassword\nhttps://a.example/\tu\tp,q"), [["url", "username", "password"], ["https://a.example/", "u", "p,q"]]);
  assert.deepEqual(vi.parseCsv('a,b\nx"y,"z"'), [["a", "b"], ['x"y', "z"]]);
  assert.throws(() => vi.parseCsv('url,username,password\nhttps://a.example/,u,"p'), /quoted/);
});

test("an export's columns are found by name, and usernames and passwords stay as written", () => {
  assert.deepEqual(vi.readExport('name,url,username,password,note\nx,https://a.example/, alice ," p ",n1\n'), [{ url: "https://a.example/", username: " alice ", password: " p ", note: "n1" }]);
  // Bitwarden's columns; its one-time-code secret is never read.
  const bw = vi.readExport("folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n,,login,A,,,0,https://a.example/,al,pw,JBSWY3DPEHPK3PXP\n");
  assert.deepEqual(bw, [{ url: "https://a.example/", username: "al", password: "pw", note: "" }]);
  assert.throws(() => vi.readExport("name,site,user\na,b,c"), /url, username and password/);
  assert.throws(() => vi.readExport(""), /empty/);
});

test("a row signs in on a built-in platform by its site, else on its own page without query or user info", () => {
  assert.deepEqual(vi.target("https://accounts.google.com/signin/v2?continue=x", platforms), { platform: "google", url: null, host: "accounts.google.com", label: "Google" });
  assert.equal(vi.target("https://www.lidl.cz/mujucet", platforms).platform, "lidl");
  assert.equal(vi.target("https://www.instagram.com/", platforms).platform, "instagram");
  assert.equal(vi.target("https://notgoogle.com/", platforms).platform, "other");
  assert.deepEqual(vi.target("https://alice%40mail.example:pw@www.bank.example/login?user=alice@mail.example#top", platforms), {
    platform: "other",
    url: "https://www.bank.example/login",
    host: "www.bank.example",
    label: "bank.example",
  });
  const skips = [
    ["android://hash@com.example.app/", "app"],
    ["http://shop.example/", "insecure"],
    ["https://192.168.1.1/", "local"],
    ["https://nas.local/", "local"],
    ["https://router/", "local"],
    ["https://[::1]/", "local"],
    ["ftp://files.example/", "invalid"],
    ["not a url", "invalid"],
    [`https://a.example/${"x".repeat(3000)}`, "invalid"],
  ];
  for (const [url, why] of skips) assert.equal(vi.target(url, platforms).skip, why, url);
});

test("planning an import leaves out what the vault has, repeats, what a desktop can't use, and notes", async () => {
  const print = vi.makePrint();
  const rows = vi.readExport(
    [
      "name,url,username,password,note",
      "a,https://accounts.google.com/,alice@example.com,pw1,",
      "a,https://mail.google.com/,Alice@example.com ,pw1,",
      "b,https://www.bank.example/login,alice.novak,pw2,PIN hint",
      "b,https://www.bank.example/other,alice.novak,pw2,",
      "b,https://m.bank.example/,alice.novak,pw2,",
      "c,https://shop.example/,alice,pw3,",
      "c,https://www.shop.example/cart,alice,pw4,",
      "d,android://h@com.example.app/,alice,pw5,",
      "e,http://old.example/,alice,pw6,",
      "f,https://nopass.example/,alice,,",
      `g,https://long.example/,alice,${"x".repeat(2100)},`,
    ].join("\n"),
  );
  const known = [{ platform: "other", site: "shop.example", username: "alice", print: await print("pw3") }];
  const plan = await vi.planImport(rows, { platforms, known, print });
  assert.deepEqual(
    plan.add.map((a: any) => [a.platform, a.url, a.label, a.username, a.password]),
    [
      ["google", null, "Google", "alice@example.com", "pw1"],
      ["other", "https://www.bank.example/login", "bank.example", "alice.novak", "pw2"],
      // Another host of the same site: no public suffix list here, so it comes in and shows as a duplicate.
      ["other", "https://m.bank.example/", "m.bank.example", "alice.novak", "pw2"],
      ["other", "https://www.shop.example/cart", "shop.example", "alice", "pw4"],
    ],
  );
  assert.equal(plan.same, 3);
  assert.deepEqual(plan.skipped, { app: ["com.example.app"], insecure: ["old.example"], local: [], invalid: [], empty: ["nopass.example"], long: ["long.example"] });
  assert.equal(plan.notes, 1);
});

test("duplicates: one sign-in stays per account and site, and copies with its password are marked", () => {
  const items = [
    { id: "ent_b", platform: "other", url: "https://www.bank.example/login", site: "bank.example", created_at: 2, username: "alice", print: "P" },
    { id: "ent_a", platform: "other", url: "https://m.bank.example/", site: "bank.example", created_at: 1, username: "Alice ", print: "P" },
    { id: "ent_c", platform: "other", url: "https://bank.example/x", site: "bank.example", created_at: 3, username: "alice", print: "Q" },
    { id: "ent_d", platform: "other", url: "https://bank.example/", site: "bank.example", created_at: 4, username: "bob", print: "P" },
    { id: "ent_e", platform: "other", url: "https://bank.example/", site: "bank.example", created_at: 5, username: "alice", print: undefined },
    { id: "ent_g2", platform: "other", url: "https://accounts.google.com/", site: "google.com", created_at: 1, username: "al", print: "G" },
    { id: "ent_g1", platform: "google", url: null, site: "google.com", created_at: 9, username: "al", print: "G" },
  ];
  assert.deepEqual(
    vi.duplicates(items).map((g: any) => [g.keep.id, g.others.map((o: any) => o.id), g.copies.map((o: any) => o.id), g.differ]),
    [
      ["ent_a", ["ent_b", "ent_c"], ["ent_b"], true],
      ["ent_g1", ["ent_g2"], ["ent_g2"], false],
    ],
  );
});

/** A server with the owner signed in; `call` is the app's, recording every request it sends. */
async function server() {
  const dataDir = mkdtempSync(join(tmpdir(), "tandesk-import-"));
  const config = loadConfig({ DATA_DIR: dataDir, ADMIN_PASSWORD: PASSWORD, PUBLIC_URL: "https://tandesk.test" });
  const db = openDb(config.dataDir);
  const docker = { image: { state: "ready" }, states: async () => new Map(), hostResources: async () => ({ cpus: 4, memoryBytes: 8 * 1024 ** 3 }) } as any;
  const push = createPush(config, db);
  const core = createCore(config, db, docker, push);
  const vault = createVault(db);
  const state = { shown: "about:blank" };
  const browser = { peekUrl: async () => state.shown, clearPasswords: async () => {} } as any;
  const signin = createSignIn(db, core, browser, vault);
  const http = createHttp({ config, core, docker, desktop: {} as any, browser, push, tokens: createTokens(config, db), vault, signin });
  await new Promise<void>((res) => http.listen(0, "127.0.0.1", res));
  closers.push(() => (http.close(), http.closeAllConnections(), db.raw.close()));
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  const sent: string[] = [];
  const raw = async (path: string, { method = "GET", body, who = cookie }: { method?: string; body?: unknown; who?: string } = {}) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    sent.push(`${method} ${path} ${text ?? ""}`);
    const res = await fetch(`${base}/api${path}`, { method, headers: { cookie: who, "x-tandesk": "1", "content-type": "application/json" }, body: text });
    return { status: res.status, body: (await res.json()) as any };
  };
  const call = async (path: string, opts: { method?: string; body?: unknown } = {}) => {
    const r = await raw(path, opts);
    if (r.status !== 200) throw new Error(r.body?.error ?? String(r.status));
    return r.body;
  };
  /** A device of the owner's: the first one is approved at once, later ones by the first. */
  const device = async (name: string, by?: { dev: any; keys: any }) => {
    const keys = await vc.makeDeviceKeys();
    const dev = await call("/vault/devices", { method: "POST", body: { name, enc_key: keys.encKey, sign_key: keys.signKey } });
    if (by) {
      const v = await call("/vault");
      const { boxes } = await call(`/vault/sealed?device=${by.dev.id}`);
      const sealed: Record<string, unknown> = {};
      for (const e of v.entries) sealed[e.id] = await vc.seal(e, dev, await vc.open(e, by.dev.id, by.keys.ecdh.privateKey, boxes[e.id]));
      await call(`/vault/devices/${dev.id}/approve`, { method: "POST", body: { by: by.dev.id, signature: await vc.signApproval(by.keys.ecdsa.privateKey, dev), sealed } });
    }
    return { dev, keys };
  };
  return { db, core, base, cookie, dataDir, state, sent, raw, call, device };
}

test("an import over HTTP: the server gets boxes, addresses and names, and every box opens again", async () => {
  const s = await server();
  const phone = await s.device("phone");
  const mac = await s.device("mac", phone);
  const rows = ["name,url,username,password,note"];
  for (let i = 0; i < 230; i++) rows.push(`site${i}.example,https://login.site${i}.example/signin?user=alice.import${i}%40mail.example&t=URLTOKEN${i},alice.import${i}@mail.example,"Imp0rt,Secret""${i}",NOTE-PIN-${i}`);
  rows.push("Google,https://accounts.google.com/v3/signin/identifier,alice.import@gmail.example,Imp0rt-Google,");
  const csv = rows.join("\r\n");
  const v = await s.call("/vault");
  const print = vi.makePrint();
  const plan = await vi.planImport(vi.readExport(csv), { platforms: v.platforms, known: [], print });
  assert.equal(plan.add.length, 231);
  assert.equal(plan.notes, 230);
  const progress: number[] = [];
  const devices = v.devices.filter((d: any) => d.status === "approved");
  assert.equal(devices.length, 2);
  s.sent.length = 0;
  assert.equal(await vi.saveImport(plan.add, { devices, call: s.call, onProgress: (n: number) => progress.push(n) }), 231);
  assert.ok(progress.length >= 3 && progress.at(-1) === 231, String(progress));

  // Nothing from the file in any request, nor in the database's files.
  const leaks = ["alice.import", "Imp0rt", "Secret", "NOTE-PIN", "URLTOKEN", "mail.example", csv.slice(0, 40)];
  for (const r of s.sent) for (const l of leaks) assert.ok(!r.includes(l), `${l} sent in ${r.slice(0, 80)}`);
  s.db.raw.exec("PRAGMA wal_checkpoint(FULL)");
  for (const f of readdirSync(s.dataDir).filter((f) => f.startsWith("tandesk.db"))) {
    const bytes = readFileSync(join(s.dataDir, f));
    for (const l of leaks) assert.ok(!bytes.includes(l), `${l} in ${f}`);
  }

  // The server has the addresses without query, names made from them, and a box per device.
  const after = await s.call("/vault");
  assert.equal(after.entries.length, 231);
  const bank = after.entries.find((e: any) => e.url === "https://login.site7.example/signin");
  assert.deepEqual([bank.label, bank.site, bank.enabled], ["login.site7.example", "site7.example", 1]);
  assert.deepEqual(after.entries.filter((e: any) => e.platform === "google").map((e: any) => [e.label, e.site]), [["Google", "google.com"]]);
  for (const [who, other] of [[phone, mac], [mac, phone]]) {
    const { boxes } = await s.call(`/vault/sealed?device=${who.dev.id}`);
    assert.equal(Object.keys(boxes).length, 231);
    const got = await vc.open(bank, who.dev.id, who.keys.ecdh.privateKey, boxes[bank.id]);
    assert.deepEqual(got, { username: "alice.import7@mail.example", password: 'Imp0rt,Secret"7' });
    // A box opens only for its own device.
    await assert.rejects(vc.open(bank, other.dev.id, other.keys.ecdh.privateKey, boxes[bank.id]));
  }

  // The same file again adds nothing.
  const { boxes } = await s.call(`/vault/sealed?device=${phone.dev.id}`);
  const known = [];
  for (const e of after.entries) {
    const { username, password } = await vc.open(e, phone.dev.id, phone.keys.ecdh.privateKey, boxes[e.id]);
    known.push({ platform: e.platform, site: e.site, username, print: await print(password) });
  }
  const again = await vi.planImport(vi.readExport(csv), { platforms: v.platforms, known, print });
  assert.deepEqual([again.add.length, again.same], [0, 231]);
});

test("a batch is all or nothing, sealed for exactly the approved devices; deleting is idempotent", async () => {
  const s = await server();
  const phone = await s.device("phone");
  const mac = await s.device("mac", phone);
  const devices = [phone.dev, mac.dev];
  const entry = async (id: string, url: string, label = "", only = devices) => {
    const e = { id, platform: "other", url };
    const sealed: Record<string, unknown> = {};
    for (const d of only) sealed[d.id] = await vc.seal(e, d, { username: "alice.novak", password: "pw" });
    return { ...e, label, sealed };
  };
  const batch = (body: unknown) => s.raw("/vault/entries/batch", { method: "POST", body });
  const count = async () => (await s.call("/vault")).entries.length;

  const a = await entry("ent_aaaaaaaa1", "https://a.example/");
  const b = await entry("ent_bbbbbbbb1", "https://b.example/");
  assert.deepEqual((await batch({ save: [a] })).body, { saved: 1, deleted: 0 });
  // One bad entry and nothing is saved; the error names it.
  const bad = { ...(await entry("ent_cccccccc1", "https://c.example/", "Shop")), sealed: { [phone.dev.id]: { v: 1, epk: {}, iv: "x", ct: "y" }, [mac.dev.id]: { v: 1 } } };
  const r1 = await batch({ save: [b, bad] });
  assert.equal(r1.status, 400);
  assert.match(r1.body.error, /^Shop: /);
  assert.equal(await count(), 1);
  // Sealed for one of the two approved devices only: refused.
  assert.match((await batch({ save: [await entry("ent_dddddddd1", "https://d.example/", "", [phone.dev])] })).body.error, /every approved device/);
  assert.match((await batch({ save: [b, b] })).body.error, /twice/);
  assert.match((await batch({ save: [b], delete: [b.id] })).body.error, /saved and deleted/);
  assert.match((await batch({ save: "x" })).body.error, /Bad batch/);
  assert.match((await batch({ save: Array.from({ length: 201 }, () => b) })).body.error, /At most 200/);
  assert.match((await batch({ save: [{ ...b, url: "http://b.example/" }] })).body.error, /https/);
  // Moving a sign-in to another address: the new one in, the old one out, at once.
  assert.deepEqual((await batch({ save: [b], delete: [a.id, "ent_gonegone1"] })).body, { saved: 1, deleted: 1 });
  assert.deepEqual((await s.call("/vault")).entries.map((e: any) => e.id), [b.id]);
  assert.deepEqual((await batch({ delete: [a.id] })).body, { saved: 0, deleted: 0 });
  // A batch can turn a new sign-in off; an existing one keeps its address.
  const off = await entry("ent_eeeeeeee1", "https://e.example/");
  await batch({ save: [{ ...off, enabled: false }] });
  assert.equal((await s.call("/vault")).entries.find((e: any) => e.id === off.id).enabled, 0);
  assert.match((await batch({ save: [{ ...(await entry(off.id, "https://f.example/")) }] })).body.error, /can't change/);
});

test("a device's boxes come in one request, to the owner only; a handoff offers the open site's sign-ins", async () => {
  const s = await server();
  const phone = await s.device("phone");
  const add = async (id: string, platform: string, url: string | null, label: string) => {
    const e = { id, platform, url };
    await s.call("/vault/entries", { method: "POST", body: { ...e, label, sealed: { [phone.dev.id]: await vc.seal(e, phone.dev, { username: "alice.novak", password: "pw" }) } } });
  };
  await add("ent_google001", "google", null, "Google");
  await add("ent_bank00001", "other", "https://identita.bank.example/login", "Bank · Alice");
  await add("ent_bank00002", "other", "https://www.bank.example/", "Bank · Bob");
  await add("ent_shop00001", "other", "https://shop.example/", "Shop");

  assert.equal((await s.raw(`/vault/sealed?device=${phone.dev.id}`, { who: "" })).status, 401);
  assert.equal((await s.raw("/vault/sealed?device=dev_nonexistent")).status, 400);
  assert.deepEqual(Object.keys((await s.call(`/vault/sealed?device=${phone.dev.id}`)).boxes).sort(), ["ent_bank00001", "ent_bank00002", "ent_google001", "ent_shop00001"]);

  s.db.run("INSERT INTO vms (name, size, controller, created_by, created_at, last_active_at) VALUES ('desk1', 'small', 'agent', 'test', 0, 0)");
  const h = await s.core.requestHuman({ sessionId: "s", label: "claude" }, "desk1", "Sign in to the bank");
  const redeemed = await fetch(s.base + new URL(h.link).pathname, { redirect: "manual" });
  const grant = redeemed.headers.get("set-cookie")!.split(";")[0];
  s.core.activateHandoff(h.id);
  const offer = async (who: string) => (await s.raw(`/handoffs/${h.id}/signin`, { who })).body;

  // The bank's sign-in page is open: the link sees both bank accounts, the one on that very host first.
  s.state.shown = "https://identita.bank.example/login?next=/ib";
  const guest = await offer(grant);
  assert.deepEqual(guest.entries.map((e: any) => [e.id, e.match, e.exact]), [["ent_bank00001", true, true], ["ent_bank00002", true, false]]);
  assert.deepEqual([guest.others, guest.any], [0, true]);
  // The owner gets the same, and how many others there are (the app lists them from the vault).
  const owner = await offer(s.cookie);
  assert.deepEqual([owner.entries.map((e: any) => e.id), owner.others], [["ent_bank00001", "ent_bank00002"], 2]);
  // Another site open: the link sees nothing but that the vault has sign-ins, so the app keeps
  // following the desktop. No bulk boxes either.
  s.state.shown = "https://news.example/";
  const elsewhere = await offer(grant);
  assert.deepEqual([elsewhere.entries, elsewhere.others, elsewhere.any], [[], 0, true]);
  assert.equal((await s.raw(`/vault/sealed?device=${phone.dev.id}`, { who: grant })).status, 401);
  assert.equal((await s.raw("/vault/entries/batch", { method: "POST", body: { delete: ["ent_shop00001"] }, who: grant })).status, 401);
  // One box at a time still works with the link, as the sign-in needs.
  assert.equal((await s.raw(`/vault/sealed/ent_bank00001?device=${phone.dev.id}`, { who: grant })).status, 200);
  // Every sign-in turned off: nothing to offer, and the app stops asking.
  for (const id of ["ent_google001", "ent_bank00001", "ent_bank00002", "ent_shop00001"]) await s.call(`/vault/entries/${id}/enabled`, { method: "POST", body: { on: false } });
  assert.equal((await offer(grant)).any, false);
});

test("filling by hand: only whoever drives the desktop, one sign-in at a time", async () => {
  const s = await server();
  const phone = await s.device("phone");
  const e = { id: "ent_portal001", platform: "other", url: "https://ppm.portal.example/" };
  await s.call("/vault/entries", { method: "POST", body: { ...e, label: "Portal", sealed: { [phone.dev.id]: await vc.seal(e, phone.dev, { username: "alice", password: "pw" }) } } });
  s.db.run("INSERT INTO vms (name, size, controller, created_by, created_at, last_active_at) VALUES ('desk1', 'small', 'agent', 'test', 0, 0)");
  const body = { entry: e.id, what: "all", username: "alice", password: "pw" };
  const fill = (path: string, who?: string, b: object = body) => s.raw(path, { method: "POST", body: b, ...(who === undefined ? {} : { who }) });
  const error = async (r: Promise<{ status: number; body: any }>) => { const x = await r; assert.equal(x.status, 400); return x.body.error as string; };

  assert.equal((await fill("/vms/desk1/fill", "")).status, 401);
  assert.equal((await fill("/vms/nodesk/fill")).status, 404);
  // Claude has the desktop: the owner takes it over first.
  assert.match(await error(fill("/vms/desk1/fill")), /Take over the desktop first/);

  // A handoff link (opening it hands the desktop over) fills on its own handoff only, never through
  // the owner's route.
  const h = await s.core.requestHuman({ sessionId: "s", label: "claude" }, "desk1", "Sign in to the portal");
  const redeemed = await fetch(s.base + new URL(h.link).pathname, { redirect: "manual" });
  const grant = redeemed.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await fill("/handoffs/hnd_someother/fill", grant)).status, 401);
  assert.equal((await fill("/vms/desk1/fill", grant)).status, 401);

  assert.match(await error(fill(`/handoffs/${h.id}/fill`, grant, { ...body, what: "everything" })), /username, the password or all/);
  assert.match(await error(fill(`/handoffs/${h.id}/fill`, grant, { ...body, entry: "ent_nonexistent" })), /No such vault entry/);
  assert.match(await error(fill(`/handoffs/${h.id}/fill`, grant, { entry: e.id, what: "password" })), /did not open to a password/);
  assert.match(await error(fill(`/handoffs/${h.id}/fill`, grant, { entry: e.id, what: "username", password: "pw" })), /did not open to a username/);
  // Past every check, to the desktop's browser (none in this test); a failure leaves nothing held,
  // so the next try, also the owner's, gets as far.
  for (const [path, who] of [[`/handoffs/${h.id}/fill`, grant], ["/vms/desk1/fill", undefined]] as const) {
    assert.match(await error(fill(path, who)), /browser didn't answer/);
  }
  // A sign-in turned off in Settings is not filled either.
  await s.call(`/vault/entries/${e.id}/enabled`, { method: "POST", body: { on: false } });
  assert.match(await error(fill("/vms/desk1/fill")), /turned off in Settings/);
  // Handed back to Claude: the link is over, and the owner gets nothing either.
  s.core.finishHandoff(h.id, null);
  assert.equal((await fill(`/handoffs/${h.id}/fill`, grant)).status, 401);
  assert.match(await error(fill(`/handoffs/${h.id}/fill`)), /Open the handoff first/);
  assert.match(await error(fill("/vms/desk1/fill")), /Take over the desktop first/);
});

test("the owner dismisses a request: Claude's wait ends with dismissed, the desktop goes back to Claude, the link is over", async () => {
  const s = await server();
  s.db.run("INSERT INTO vms (name, size, controller, created_by, created_at, last_active_at) VALUES ('desk1', 'small', 'agent', 'test', 0, 0)");
  const h = await s.core.requestHuman({ sessionId: "s", label: "claude" }, "desk1", "Sign in to the portal");
  const redeemed = await fetch(s.base + new URL(h.link).pathname, { redirect: "manual" });
  const grant = redeemed.headers.get("set-cookie")!.split(";")[0];
  assert.equal(s.core.getVm("desk1")!.controller, "human");
  const t0 = Date.now();
  const waiting = s.core.waitHandoff(h.id, 30);

  // Only the owner dismisses; whoever holds the link can only press Done.
  assert.equal((await s.raw(`/handoffs/${h.id}/dismiss`, { method: "POST", who: grant })).status, 401);
  assert.equal((await s.raw(`/handoffs/${h.id}/dismiss`, { method: "POST", who: "" })).status, 401);
  assert.equal((await s.raw(`/handoffs/${h.id}/dismiss`, { method: "POST" })).status, 200);

  const row = await waiting;
  assert.equal(row.status, "dismissed");
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(s.core.getVm("desk1")!.controller, "agent");
  assert.deepEqual((await s.call("/state")).handoffs, []);
  assert.equal((await s.raw(`/handoffs/${h.id}/signin`, { who: grant })).status, 401);
  assert.match((await s.raw(`/handoffs/${h.id}/dismiss`, { method: "POST" })).body.error, /already finished/);
  assert.match((await s.raw(`/handoffs/${h.id}/done`, { method: "POST", body: {} })).body.error, /already finished/);

  // A request nobody opened yet leaves the desktop with whoever has it: here the owner, who took it over.
  s.core.setController("desk1", "human", "you");
  const h2 = await s.core.requestHuman({ sessionId: "s", label: "claude" }, "desk1", "Solve the captcha");
  await s.call(`/handoffs/${h2.id}/dismiss`, { method: "POST" });
  assert.equal(s.core.getHandoff(h2.id)!.status, "dismissed");
  assert.equal(s.core.getVm("desk1")!.controller, "human");
});

test("the sign-in panel lists an account once, though the vault holds it twice", () => {
  const e = (id: string, site: string, updated_at: number) => ({ id, label: "Instagram", platform: "instagram", url: null, site, updated_at });
  const names: Record<string, string> = { a: "folkopad", b: "other", c: "FolkOpad ", d: "folkopad" };
  const username = (x: { id: string }) => names[x.id] ?? "";
  const list = [e("a", "instagram.com", 1), e("b", "instagram.com", 1), e("c", "instagram.com", 5), e("d", "folkopad.cz", 1), e("x", "instagram.com", 9), e("y", "instagram.com", 9)];
  // The copy changed last stands in the first one's place; another account, another site and
  // sign-ins whose usernames this device hasn't read yet stay rows of their own.
  assert.deepEqual(vi.oneEach(list, username).map((x: { id: string }) => x.id), ["c", "b", "d", "x", "y"]);
  assert.equal(vi.accountOf(list[0], username), vi.accountOf(list[2], username));
  assert.notEqual(vi.accountOf(list[4], username), vi.accountOf(list[5], username));
});
