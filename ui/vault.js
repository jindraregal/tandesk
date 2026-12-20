// The sign-in vault in the app: this device's keys (IndexedDB, non-extractable), the Sign-ins page
// (the sign-ins with search, editing and tidying up, devices, and importing a password export), and
// the sign-in panel while the owner drives a desktop. Usernames and passwords exist in plaintext
// only on this device: to seal them, to show usernames, and for the moment of handing one to the
// server to type.
import { icon } from "/icons.js";
import { fingerprint, makeDeviceKeys, open, seal, signApproval } from "/vault-crypto.js";
import { accountOf, duplicates, makePrint, newId, oneEach, planImport, readExport, saveImport } from "/vault-import.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ago = (ms) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
};
const enc = encodeURIComponent;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

async function call(path, { method = "GET", body } = {}) {
  const res = await fetch(`/api${path}`, { method, headers: { "x-tandesk": "1", ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data?.error ?? res.statusText);
  return data;
}

// ---- this device's keys -----------------------------------------------------

function store(mode, fn) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("tandesk-vault", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("keys");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction("keys", mode);
      const r = fn(tx.objectStore("keys"));
      tx.oncomplete = () => resolve(r?.result);
      tx.onerror = () => reject(tx.error);
    };
  });
}
/** {id, name, ecdh, ecdsa}: the device id the server gave, and the private keys (CryptoKey). */
export const localDevice = () => store("readonly", (s) => s.get("device")).catch(() => null);
const saveLocal = (v) => store("readwrite", (s) => s.put(v, "device"));
const forgetLocal = () => store("readwrite", (s) => s.delete("device"));

const deviceName = () => (/iPhone/.test(navigator.userAgent) ? "iPhone" : /iPad/.test(navigator.userAgent) ? "iPad" : /Android/.test(navigator.userAgent) ? "Android phone" : /Mac/.test(navigator.userAgent) ? "Mac" : "Computer");

async function setUpDevice(name) {
  if (!globalThis.crypto?.subtle || !globalThis.indexedDB) throw new Error("This browser can't keep vault keys.");
  const keys = await makeDeviceKeys();
  const d = await call("/vault/devices", { method: "POST", body: { name, enc_key: keys.encKey, sign_key: keys.signKey } });
  await saveLocal({ id: d.id, name: d.name, ecdh: keys.ecdh.privateKey, ecdsa: keys.ecdsa.privateKey });
  await navigator.storage?.persist?.().catch(() => {});
  return d;
}

// ---- reading the boxes on this device -------------------------------------------

/**
 * What this page has read, per version of a sign-in (id and updated_at): its username and a
 * fingerprint of its password, to show and compare them here, or `fail` when this device can't open it.
 */
const known = new Map();
const printOf = makePrint();
const keyOf = (e) => `${e.id}:${e.updated_at}`;
const readOf = (e) => known.get(keyOf(e));
const nameOf = (e) => readOf(e)?.username ?? "";
const boxPath = (e, me) => `/vault/sealed/${enc(e.id)}?device=${enc(me.id)}`;

async function openEntry(entry, me) {
  return open(entry, me.id, me.ecdh, await call(boxPath(entry, me)));
}

async function learn(e, me, box) {
  try {
    const s = await open(e, me.id, me.ecdh, box);
    known.set(keyOf(e), { username: String(s.username ?? ""), print: await printOf(s.password) });
  } catch {
    known.set(keyOf(e), { fail: true });
  }
}

/** Runs `fn` over `list` sixteen at a time, so thousands of sign-ins don't freeze the page. */
async function each(list, fn, onProgress) {
  for (let i = 0; i < list.length; i += 16) {
    await Promise.all(list.slice(i, i + 16).map(fn));
    onProgress?.(Math.min(i + 16, list.length), list.length);
  }
}

/**
 * Reads the sign-ins this page hasn't read yet: a few one box each (as a handoff link may), more in
 * one request, which only the owner may make. Resolves whether there was anything to read.
 */
async function readAll(entries, me, onProgress) {
  const todo = entries.filter((e) => !known.has(keyOf(e)));
  if (!todo.length) return false;
  if (todo.length <= 20) {
    await Promise.all(
      todo.map(async (e) => {
        try {
          await learn(e, me, await call(boxPath(e, me)));
        } catch (err) {
          if (/no copy/.test(err.message)) known.set(keyOf(e), { fail: true });
        }
      }),
    );
    return true;
  }
  const { boxes } = await call(`/vault/sealed?device=${enc(me.id)}`);
  await each(
    todo,
    async (e) => {
      if (boxes[e.id]) await learn(e, me, boxes[e.id]);
      else known.set(keyOf(e), { fail: true });
    },
    onProgress,
  );
  return true;
}

// ---- the Sign-ins page --------------------------------------------------------

/** What the list of sign-ins shows; kept while the page is drawn again after a change. */
const look = { q: "", filter: "all", limit: 100, picked: new Set(), select: false, open: new Set() };
/** The name of an imported file, until the owner says it's deleted. */
const NOTICE = "tandesk-vault-imported";
const LEFT_OUT = {
  app: ["Android app", "Android apps"],
  insecure: ["site without https", "sites without https"],
  local: ["address on a local network", "addresses on a local network"],
  invalid: ["unreadable address", "unreadable addresses"],
  empty: ["sign-in without a password", "sign-ins without a password"],
  long: ["password too long to encrypt", "passwords too long to encrypt"],
};
const FILTERS = [["all", "All"], ["dupes", "Duplicates"], ["off", "Off"], ["closed", "Can't open here"]];
const BADGE = { keep: "suggested to keep", copy: "same password", differs: "different password" };

/** A rounded letter for a sign-in, coloured by its name so the same account looks the same everywhere. */
export function avatar(label) {
  const s = String(label ?? "").trim();
  let h = 0;
  for (const ch of s.toLowerCase()) h = (h * 31 + ch.codePointAt(0)) % 360;
  return `<span class="avatar" style="--h:${h}" aria-hidden="true">${esc((s.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase())}</span>`;
}

export async function renderVault(el, ctx, redraw = false) {
  const { toast, confirmButton, action } = ctx;
  if (!redraw) Object.assign(look, { q: "", filter: "all", limit: 100, picked: new Set(), select: false, open: new Set() });
  const [v, me0] = await Promise.all([call("/vault"), localDevice()]);
  let me = me0;
  const mine = me && v.devices.find((d) => d.id === me.id);
  if (me && !mine) {
    await forgetLocal();
    me = null;
  }
  const approvedMe = mine?.status === "approved";
  const approved = v.devices.filter((d) => d.status === "approved");
  const waiting = approvedMe ? v.devices.filter((d) => d.status === "pending").length : 0;
  if (waiting) look.open.add("devices");
  const platformName = (p) => v.platforms.find((x) => x.id === p)?.name ?? "Other site";
  const byId = new Map(v.entries.map((e) => [e.id, e]));
  for (const id of look.picked) if (!byId.has(id)) look.picked.delete(id);
  const again = async () => {
    const y = scrollY;
    await renderVault(el, ctx, true);
    scrollTo(0, y);
  };
  const hist = v.history.slice(0, 15);
  const imported = localStorage.getItem(NOTICE);
  const fold = (id, title, body, extra = "") => `<details class="card fold" data-fold="${id}"${look.open.has(id) ? " open" : ""}><summary>${title}${extra}</summary><div class="fold-body stack">${body}</div></details>`;
  el.innerHTML = `
    ${imported ? `<div class="card alert stack" id="vault-notice">
      <b>Now delete the exported file</b>
      <div class="small">“${esc(imported)}” holds your passwords in plain text. Delete it from this device and empty the trash (on iPhone: Files → Recently Deleted). Tandesk keeps only the encrypted copies.</div>
      <div class="row"><button class="primary sm" id="vault-notice-done">Done, it's deleted</button></div>
    </div>` : ""}
    ${!mine ? `<div class="card stack">
      <b>Set up this device</b>
      <div class="small muted">Your passwords are encrypted for the devices you approve, so only they can open them. Set this one up to sign in from it${v.devices.length ? ", then approve it on a device that already has access" : ""}.</div>
      <div class="row"><button class="primary" id="vault-setup">Set up this device</button></div>
    </div>` : approvedMe ? "" : `<div class="card alert stack">
      <b>Waiting for approval</b>
      <div class="small">Open Sign-ins on a device that already has access and approve <b>${esc(mine.name)}</b> under Devices. Check that it shows this code: <span class="mono" data-fp="${esc(mine.id)}"></span></div>
    </div>`}
    <div class="vbar">
      ${v.entries.length ? `<input id="vault-q" type="search" placeholder="Search ${plural(v.entries.length, "sign-in")}" aria-label="Search sign-ins" autocomplete="off" spellcheck="false" value="${esc(look.q)}">` : `<span class="grow"></span>`}
      ${approvedMe ? `<button class="primary" id="vault-new">${icon.plus}Add</button>` : ""}
    </div>
    <div class="card" id="vault-add" hidden></div>
    ${v.entries.length ? `<div class="vtools">
        <div class="fchips" id="vault-filter" role="group" aria-label="Show"></div>
        <button class="link" id="vault-select">${look.select ? "Done" : "Select"}</button>
      </div>
      <div class="row vbulk" id="vault-bulk"${look.select ? "" : " hidden"}>
        <button class="sm" id="vault-pick-all"></button>
        <button class="sm" id="vault-pick-copies" hidden></button>
        <button class="sm" id="vault-pick-none" hidden>Clear</button>
        <span class="grow"></span>
        <button class="sm danger" id="vault-del" hidden></button>
      </div>
      <div class="small muted" id="vault-status"></div>
      <div class="card list-card" id="vault-rows"></div>
      <button id="vault-more" hidden></button>` : `<div class="card empty">No passwords saved yet.${approvedMe ? " Add one, or import them from Chrome below." : ""}</div>`}
    <h2>More</h2>
    ${fold(
      "devices",
      "Devices",
      v.devices.map((d) => `<div class="row" style="flex-wrap:nowrap">
          <span class="grow">${esc(d.name)}${d.id === me?.id ? " (this one)" : ""} ${d.status === "pending" ? `<span class="badge">waiting for approval</span>` : ""}
            <div class="small muted"><span class="mono" data-fp="${esc(d.id)}"></span> · added ${ago(d.created_at)}${d.last_used_at ? ` · used ${ago(d.last_used_at)}` : ""}</div></span>
          ${d.status === "pending" && approvedMe ? `<button class="primary sm" data-approve-dev="${esc(d.id)}">Approve</button>` : ""}
          <button class="sm" data-del-dev="${esc(d.id)}">Remove</button>
        </div>`).join("") || `<div class="muted small">No devices yet.</div>`,
      `<span class="muted" style="font-weight:400">${v.devices.length}</span>${waiting ? ` <span class="badge human">${waiting} to approve</span>` : ""}`,
    )}
    ${approvedMe ? fold(
      "import",
      "Import passwords",
      `<div class="small muted">Export them from Chrome (Password Manager → Settings → Export passwords) and pick the file here; other CSV files with url, username and password columns work too. The file is read and encrypted on this device: Tandesk gets the encrypted sign-ins and their page addresses, nothing else from it.</div>
        <input id="vault-file" type="file" accept=".csv,text/csv">
        <div class="stack" id="vault-plan"></div>`,
    ) : ""}
    ${hist.length ? fold(
      "history",
      "Recent sign-ins",
      `<ul class="list">${hist.map((h) => `<li><span class="small muted" style="flex:none;width:72px">${ago(h.started_at)}</span><span class="grow"><b>${esc(h.label)}</b> on ${esc(h.vm)} · ${esc(h.status.replace("_", " "))}<div class="small muted">${esc(h.step)}</div></span></li>`).join("")}</ul>`,
    ) : ""}
    ${v.recipes?.length ? fold(
      "recipes",
      "Learned sign-in steps",
      `<div class="small muted">For sites without built-in steps, Tandesk works out which fields and buttons to use and keeps them here, never what was typed. If a site's sign-in keeps failing, forget its steps.</div>
        ${v.recipes.map((r) => `<div class="row" style="flex-wrap:nowrap">
          <span class="grow ellipsis"><b>${esc(r.domain)}</b><div class="small muted">${Number(r.steps)} steps, ${r.source === "claude" ? "worked out by Claude" : "found by rules"} · used ${Number(r.runs)}×${r.fails ? ` · relearned ${Number(r.fails)}×` : ""}${r.last_ok_at ? ` · last signed in ${ago(r.last_ok_at)}` : ""}</div></span>
          <button class="sm" data-forget="${esc(r.domain)}">Forget</button>
        </div>`).join("")}`,
    ) : ""}
    ${fold(
      "how",
      "How it works",
      `<div class="small muted">Usernames and passwords are encrypted on your device for the keys of your approved devices; Tandesk keeps only ciphertext it can't open, plus each sign-in's name and page address. When you drive a desktop (Claude asked for a hand, or you took it over), its sign-ins show next to the screen: <b>Sign in</b> has Tandesk open the site and sign in, and the fill buttons type the username, the password, or both and Enter into the field you tapped. This device opens the password, Tandesk types it into the desktop's browser and forgets it. Claude's screen and browser tools stay off meanwhile. 2FA and captchas stay yours, in the live view.</div>`,
    )}`;

  for (const f of el.querySelectorAll("[data-fp]")) {
    const d = v.devices.find((x) => x.id === f.dataset.fp);
    if (d) fingerprint(d).then((fp) => (f.textContent = fp));
  }
  for (const d of el.querySelectorAll("details[data-fold]")) {
    d.addEventListener("toggle", () => (d.open ? look.open.add(d.dataset.fold) : look.open.delete(d.dataset.fold)));
  }
  el.querySelector("#vault-notice-done")?.addEventListener("click", () => {
    localStorage.removeItem(NOTICE);
    el.querySelector("#vault-notice")?.remove();
  });
  el.querySelector("#vault-setup")?.addEventListener("click", action(async () => {
    const name = prompt("Name this device", deviceName());
    if (!name) return;
    const d = await setUpDevice(name);
    toast(d.status === "approved" ? "This device holds the vault key" : "Set up. Approve it from a device that has vault access.");
    await again();
  }));
  el.querySelectorAll("[data-approve-dev]").forEach((b) => b.addEventListener("click", action(async () => {
    const d = v.devices.find((x) => x.id === b.dataset.approveDev);
    if (!confirm(`Approve "${d.name}"? It must show the code ${await fingerprint(d)}.`)) return;
    // Every sign-in, opened here and sealed for the new device: the server checks that none is missing.
    const { entries } = await call("/vault");
    const { boxes } = entries.length ? await call(`/vault/sealed?device=${enc(me.id)}`) : { boxes: {} };
    const sealed = {};
    let bad = 0;
    await each(
      entries,
      async (e) => {
        try {
          sealed[e.id] = await seal(e, d, await open(e, me.id, me.ecdh, boxes[e.id]));
        } catch {
          bad++;
        }
      },
      (n, t) => (b.textContent = `Approving… ${n} of ${t}`),
    );
    b.textContent = "Approve";
    if (bad) throw new Error(`This device can't open ${plural(bad, "sign-in")}, so it can't pass them on. Approve from a device that can, or delete them (Can't open here).`);
    await call(`/vault/devices/${enc(d.id)}/approve`, { method: "POST", body: { by: me.id, signature: await signApproval(me.ecdsa, d), sealed } });
    toast(`${d.name} approved`);
    await again();
  })));
  el.querySelectorAll("[data-del-dev]").forEach((b) => confirmButton(b, "Press again to remove", async () => {
    await call(`/vault/devices/${enc(b.dataset.delDev)}`, { method: "DELETE" });
    if (b.dataset.delDev === me?.id) await forgetLocal();
    toast("Device removed");
    await again();
  }));
  el.querySelectorAll("[data-forget]").forEach((b) => confirmButton(b, "Press again to forget", async () => {
    await call(`/vault/recipes/${enc(b.dataset.forget)}`, { method: "DELETE" });
    toast("Forgotten");
    await again();
  }));

  // ---- the list: search, filters, duplicates, picking several to delete --------------

  const rows = el.querySelector("#vault-rows");
  const say = (s) => {
    const out = el.querySelector("#vault-status");
    if (out) out.textContent = s;
  };
  let list = [];
  let copies = [];
  let role = new Map();
  /** The row being edited; the list is drawn again once it's closed. */
  let editing = null;
  const groupOf = (e) => `${e.site}\n${nameOf(e).trim().toLowerCase()}`;
  const siteOf = (e) => e.site || platformName(e.platform);

  function rowHtml(e, head) {
    const r = readOf(e);
    const badges = [role.has(e.id) ? BADGE[role.get(e.id)] : "", r?.fail ? "can't open here" : ""].filter(Boolean);
    return `${head}<div class="vrow" data-row="${esc(e.id)}">
      ${look.select ? `<input type="checkbox" data-pick="${esc(e.id)}"${look.picked.has(e.id) ? " checked" : ""} aria-label="Select ${esc(e.label)}">` : ""}
      ${avatar(e.label)}
      <button type="button" class="vrow-main" data-edit="${esc(e.id)}">
        <span class="vrow-title"><b>${esc(e.label)}</b><span class="badge" data-off${e.enabled ? " hidden" : ""}>Off</span></span>
        <span class="small muted ellipsis">${[r?.username, siteOf(e)].filter(Boolean).map(esc).join(" · ")}</span>
        ${badges.length ? `<span class="row" style="gap:4px">${badges.map((b) => `<span class="badge">${b}</span>`).join("")}</span>` : ""}
      </button>
      ${look.select ? "" : icon.chevron}
    </div>`;
  }

  function paint() {
    if (!rows || editing) return;
    const groups = approvedMe ? duplicates(v.entries.map((e) => ({ ...e, ...readOf(e) }))) : [];
    role = new Map();
    for (const g of groups) {
      role.set(g.keep.id, "keep");
      for (const o of g.others) role.set(o.id, o.print === g.keep.print ? "copy" : "differs");
    }
    copies = groups.flatMap((g) => g.copies.map((c) => c.id));
    const count = { all: v.entries.length, dupes: role.size, off: v.entries.filter((e) => !e.enabled).length, closed: v.entries.filter((e) => readOf(e)?.fail).length };
    if (!count[look.filter]) look.filter = "all";
    const chips = FILTERS.filter(([k]) => k === "all" || count[k]);
    el.querySelector("#vault-filter").innerHTML =
      chips.length > 1 ? chips.map(([k, t]) => `<button type="button" data-filter="${k}" class="${k === look.filter ? "on" : ""}" aria-pressed="${k === look.filter}">${t} ${count[k]}</button>`).join("") : `<span class="small muted">${plural(count.all, "sign-in")}</span>`;
    const keep = { all: () => true, dupes: (e) => role.has(e.id), off: (e) => !e.enabled, closed: (e) => !!readOf(e)?.fail }[look.filter];
    const words = look.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hay = (e) => `${e.label} ${e.url ?? ""} ${e.site ?? ""} ${platformName(e.platform)} ${nameOf(e)}`.toLowerCase();
    const order = (e) => `${groupOf(e)}\n${role.get(e.id) === "keep" ? 0 : 1}\n${String(e.created_at).padStart(15, "0")}`;
    list = v.entries
      .filter((e) => keep(e) && words.every((w) => hay(e).includes(w)))
      .map((e) => [order(e), e])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([, e]) => e);
    const shown = list.slice(0, look.limit);
    rows.innerHTML =
      shown
        .map((e, i) => {
          const r = readOf(e);
          const head = look.filter === "dupes" && (i === 0 || groupOf(shown[i - 1]) !== groupOf(e)) ? `<div class="small muted vgroup">${esc(e.site)}${r?.username ? ` · ${esc(r.username)}` : ""}</div>` : "";
          return rowHtml(e, head);
        })
        .join("") || `<div class="empty">Nothing matches.</div>`;
    const more = el.querySelector("#vault-more");
    more.hidden = list.length <= shown.length;
    more.textContent = `Show more (${list.length - shown.length} left)`;
    bulk();
  }

  function bulk() {
    if (!rows) return;
    const all = el.querySelector("#vault-pick-all");
    all.hidden = !list.length || list.every((e) => look.picked.has(e.id));
    all.textContent = list.length === v.entries.length ? `Select all ${list.length}` : `Select these ${list.length}`;
    const c = el.querySelector("#vault-pick-copies");
    c.hidden = !copies.length || copies.every((id) => look.picked.has(id));
    c.textContent = `Duplicates with the same password (${copies.length})`;
    el.querySelector("#vault-pick-none").hidden = !look.picked.size;
    const del = el.querySelector("#vault-del");
    del.hidden = !look.picked.size;
    del.textContent = del.dataset.label = `Delete ${look.picked.size}`;
  }

  if (rows) {
    const q = el.querySelector("#vault-q");
    let typing;
    q.addEventListener("input", () => {
      clearTimeout(typing);
      typing = setTimeout(() => ((look.q = q.value), (look.limit = 100), closeEdit(), paint()), 150);
    });
    el.querySelector("#vault-filter").addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-filter]");
      if (b) (look.filter = b.dataset.filter), (look.limit = 100), closeEdit(), paint();
    });
    el.querySelector("#vault-select").addEventListener("click", (ev) => {
      look.select = !look.select;
      if (!look.select) look.picked.clear();
      ev.currentTarget.textContent = look.select ? "Done" : "Select";
      el.querySelector("#vault-bulk").hidden = !look.select;
      closeEdit();
      paint();
    });
    el.querySelector("#vault-more").addEventListener("click", () => ((look.limit += 100), paint()));
    el.querySelector("#vault-pick-all").addEventListener("click", () => (list.forEach((e) => look.picked.add(e.id)), paint()));
    el.querySelector("#vault-pick-copies").addEventListener("click", () => (copies.forEach((id) => look.picked.add(id)), paint()));
    el.querySelector("#vault-pick-none").addEventListener("click", () => (look.picked.clear(), paint()));
    confirmButton(el.querySelector("#vault-del"), "Press again to delete", async () => {
      const ids = [...look.picked];
      await call("/vault/entries/batch", { method: "POST", body: { delete: ids } });
      look.picked.clear();
      toast(`Deleted ${plural(ids.length, "sign-in")}`);
      await again();
    });
    rows.addEventListener("change", (ev) => {
      const t = ev.target;
      if (!t.dataset.pick) return;
      if (t.checked) look.picked.add(t.dataset.pick);
      else look.picked.delete(t.dataset.pick);
      bulk();
    });
    rows.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-edit]");
      if (!b) return;
      if (look.select) {
        const box = b.closest("[data-row]").querySelector("[data-pick]");
        box.checked = !box.checked;
        box.dispatchEvent(new Event("change", { bubbles: true }));
        return;
      }
      const row = b.closest("[data-row]");
      if (editing?.row === row) return void (closeEdit(), paint());
      edit(byId.get(b.dataset.edit), row, b).catch((err) => toast(err.message));
    });
  }

  // ---- adding and editing one ---------------------------------------------------

  const fields = (e, username = "") => `
    <select name="platform"${e ? " disabled" : ""} aria-label="Site">${v.platforms.map((p) => `<option value="${esc(p.id)}"${e?.platform === p.id ? " selected" : ""}>${esc(p.name)}</option>`).join("")}<option value="other"${e?.platform === "other" ? " selected" : ""}>Other site…</option></select>
    <input name="url" type="url" placeholder="Sign-in page, https://…" aria-label="Sign-in page" spellcheck="false" value="${esc(e?.url ?? "")}">
    <input name="label" placeholder="Name (optional), e.g. Google · work" aria-label="Name" maxlength="60" value="${esc(e?.label ?? "")}">
    <input name="username" placeholder="E-mail or username" aria-label="E-mail or username" autocomplete="off" spellcheck="false" autocapitalize="off" value="${esc(username)}">
    <input name="password" type="password" placeholder="${e ? "New password, or leave empty to keep it" : "Password"}" aria-label="Password" autocomplete="new-password"${e ? "" : " required"}>
    <div class="small muted">Encrypted here for: ${approved.map((d) => esc(d.name)).join(", ")}.</div>`;
  const formHtml = (e, username = "") => `<form class="vform stack" autocomplete="off">
    ${e ? `<label class="switch row"><span class="grow">Use this sign-in<div class="small muted">Off hides it when you drive a desktop.</div></span><input type="checkbox" data-on${e.enabled ? " checked" : ""}></label>` : `<b>New sign-in</b>`}
    ${approvedMe ? (e ? "<hr>" : "") + fields(e, username) : ""}
    <div class="row">${approvedMe ? `<button class="primary">Save</button>` : ""}<button type="button" data-cancel>${approvedMe ? "Cancel" : "Close"}</button>${e ? `<span class="grow"></span><button type="button" class="danger" data-delete>Delete</button>` : ""}</div>
  </form>`;

  function bindForm(form, old, close) {
    const f = form.elements;
    if (f.platform) {
      const showUrl = () => {
        const other = f.platform.value === "other";
        f.url.hidden = !other;
        f.url.required = other;
      };
      f.platform.addEventListener("change", showUrl);
      showUrl();
    }
    form.querySelector("[data-cancel]").addEventListener("click", close);
    if (old) {
      const on = form.querySelector("[data-on]");
      on.addEventListener("change", async () => {
        try {
          await call(`/vault/entries/${enc(old.id)}/enabled`, { method: "POST", body: { on: on.checked } });
          old.enabled = on.checked ? 1 : 0;
          editing?.row.querySelector("[data-off]")?.toggleAttribute("hidden", !!old.enabled);
          toast(on.checked ? "Sign-in on" : "Sign-in off");
        } catch (err) {
          on.checked = !on.checked;
          toast(err.message);
        }
      });
      confirmButton(form.querySelector("[data-delete]"), "Press again to delete", async () => {
        await call(`/vault/entries/${enc(old.id)}`, { method: "DELETE" });
        look.picked.delete(old.id);
        toast("Deleted");
        editing = null;
        await again();
      });
    }
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!approvedMe) return;
      const btn = form.querySelector("button.primary");
      btn.disabled = true;
      try {
        await saveForm(form, old);
        toast("Saved");
        editing = null;
        await again();
      } catch (err) {
        toast(err.message);
      } finally {
        btn.disabled = false;
      }
    });
  }

  async function saveForm(form, old) {
    const f = form.elements;
    const platform = f.platform.value;
    let url = null;
    if (platform === "other") {
      try {
        url = new URL(f.url.value.trim()).href;
      } catch {
        throw new Error("Type the sign-in page's address, https://…");
      }
    }
    let secret = { username: f.username.value, password: f.password.value };
    if (old && !secret.password) {
      try {
        secret.password = (await openEntry(old, me)).password;
      } catch {
        throw new Error("This device can't open the saved password: type it again.");
      }
    }
    // A new address makes a new sign-in, as its boxes are bound to the address; it replaces the old one.
    const moved = !!old && url !== (old.url && new URL(old.url).href);
    const entry = { id: old && !moved ? old.id : newId(), platform, url };
    // Sealed for the devices approved right now; the server refuses if that list changed meanwhile.
    const devices = (await call("/vault")).devices.filter((d) => d.status === "approved");
    const sealed = {};
    for (const d of devices) sealed[d.id] = await seal(entry, d, secret);
    secret = null;
    f.password.value = "";
    const row = { ...entry, label: f.label.value.trim(), sealed };
    if (moved) await call("/vault/entries/batch", { method: "POST", body: { save: [{ ...row, enabled: !!old.enabled }], delete: [old.id] } });
    else await call("/vault/entries", { method: "POST", body: row });
  }

  function closeEdit() {
    if (!editing) return;
    editing.form?.remove();
    editing.row.classList.remove("editing");
    editing = null;
  }

  async function edit(e, row, button) {
    if (!e || !row) return;
    closeEdit();
    button.disabled = true;
    try {
      if (approvedMe && !readOf(e)) await readAll([e], me);
    } finally {
      button.disabled = false;
    }
    const r = readOf(e);
    row.classList.add("editing");
    row.insertAdjacentHTML("afterend", formHtml(e, r?.username ?? ""));
    const form = row.nextElementSibling;
    editing = { row, form };
    if (approvedMe && (!r || r.fail)) Object.assign(form.elements.password, { required: true, placeholder: "Password (this device can't open the saved one)" });
    bindForm(form, e, () => (closeEdit(), paint()));
    form.elements.label?.focus({ preventScroll: true });
  }

  el.querySelector("#vault-new")?.addEventListener("click", () => {
    const box = el.querySelector("#vault-add");
    const close = () => ((box.hidden = true), (box.innerHTML = ""));
    if (!box.hidden) return close();
    box.innerHTML = formHtml(null);
    box.hidden = false;
    bindForm(box.firstElementChild, null, close);
    box.querySelector("select").focus();
  });

  // ---- importing a password export ----------------------------------------------

  const file = el.querySelector("#vault-file");
  const planEl = el.querySelector("#vault-plan");
  /** What importing the picked file would do; it holds the file's passwords until saved or dropped. */
  let plan = null;
  file?.addEventListener("change", async () => {
    const f = file.files?.[0];
    plan = null;
    planEl.innerHTML = "";
    if (!f) return;
    planEl.innerHTML = `<div class="small muted">Reading ${esc(f.name)}…</div>`;
    try {
      if (f.size > 20_000_000) throw new Error("That file is too big for a password export.");
      let found = readExport(await f.text());
      localStorage.setItem(NOTICE, f.name.slice(0, 120));
      // What the vault has already, to leave it out.
      await readAll(v.entries, me, (n, t) => (planEl.innerHTML = `<div class="small muted">Comparing with the saved sign-ins… ${n} of ${t}</div>`));
      const have = v.entries.filter((e) => readOf(e) && !readOf(e).fail).map((e) => ({ platform: e.platform, site: e.site, ...readOf(e) }));
      plan = await planImport(found, { platforms: v.platforms, known: have, print: printOf });
      found = null;
      showPlan(f.name);
      paint();
    } catch (err) {
      file.value = "";
      planEl.innerHTML = `<div class="small err">${esc(err.message)}</div>`;
    }
  });

  function showPlan(name) {
    const p = plan;
    const left = Object.entries(p.skipped).filter(([, hosts]) => hosts.length);
    const leftN = left.reduce((n, [, hosts]) => n + hosts.length, 0);
    const total = v.entries.length + p.add.length;
    const go = p.add.length > 0 && total <= 5000;
    planEl.innerHTML = `
      <div><b>${esc(name)}</b>: ${p.add.length ? `${plural(p.add.length, "new sign-in")} to save` : "nothing new to save"}.${p.same ? ` ${p.same} already saved or repeated in the file.` : ""}</div>
      ${leftN ? `<details><summary class="small">${leftN} left out</summary><ul class="small" style="margin:6px 0;padding-left:18px">${left
        .map(([k, hosts]) => {
          const u = [...new Set(hosts)].filter(Boolean);
          return `<li>${hosts.length} ${LEFT_OUT[k][hosts.length === 1 ? 0 : 1]}${u.length ? `: ${esc(u.slice(0, 40).join(", "))}${u.length > 40 ? ", …" : ""}` : ""}</li>`;
        })
        .join("")}</ul></details>` : ""}
      ${p.notes ? `<div class="small muted">Notes aren't imported (${p.notes === 1 ? "1 row has one" : `${p.notes} rows have one`}).</div>` : ""}
      ${total > 5000 ? `<div class="small err">The vault holds up to 5000 sign-ins and this would make ${total}. Delete some first.</div>` : ""}
      <div class="row">${go ? `<button class="primary" id="vault-import">Save ${plural(p.add.length, "sign-in")}</button>` : ""}<button id="vault-import-cancel">${go ? "Cancel" : "Close"}</button></div>
      <div class="small muted" id="vault-import-step"></div>`;
    const cancel = planEl.querySelector("#vault-import-cancel");
    cancel.addEventListener("click", () => {
      plan = null;
      file.value = "";
      again().catch((err) => toast(err.message));
    });
    planEl.querySelector("#vault-import")?.addEventListener("click", async (ev) => {
      ev.currentTarget.disabled = cancel.disabled = file.disabled = true;
      const step = planEl.querySelector("#vault-import-step");
      const all = plan.add.length;
      let failed = "";
      try {
        // Sealed for the devices approved right now; the server refuses if that list changes meanwhile.
        const devices = (await call("/vault")).devices.filter((d) => d.status === "approved");
        await saveImport(plan.add, { devices, call, onProgress: (n) => (step.textContent = `Saved ${n} of ${all}…`) });
        toast(`Imported ${plural(all, "sign-in")}`);
      } catch (err) {
        failed = err.saved ? `Saved ${err.saved} of ${all}. ${err.message} Pick the file again to add the rest: those already saved are left out.` : err.message;
      }
      plan = null;
      file.value = "";
      try {
        await again();
      } catch (err) {
        failed ||= err.message;
      }
      const out = el.querySelector("#vault-plan");
      if (failed && out) out.innerHTML = `<div class="small err">${esc(failed)}</div>`;
      el.querySelector("#vault-notice")?.scrollIntoView({ block: "center" });
    });
  }

  paint();
  if (approvedMe && rows && v.entries.some((e) => !known.has(keyOf(e)))) {
    say("Reading usernames on this device…");
    readAll(v.entries, me, (n, t) => say(`Reading usernames on this device… ${n} of ${t}`))
      .then(() => (say(""), paint()))
      .catch((err) => say(err.message));
  }
}

// ---- while the owner drives: the sign-in panel ---------------------------------------

/** The one panel following each sign-in attempt: a panel mounted again (the page re-rendered) takes over. */
const followers = new Map();
const COULD_NOT_OPEN = "This device could not open that password (it was saved for other devices or changed). Save it again under Sign-ins.";

/** Lower case without accents, so "zajimavosti" finds "Zajímavosti". */
const fold = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/**
 * The sign-ins matching any of the words, in name, domain or username (an e-mail mostly), best first:
 * those matching more of the words, then more of the fields, then those where a word starts a name,
 * a domain part or the username. "google jindra" puts Google accounts with jindra in the e-mail on top.
 */
export function rankSignIns(entries, query, username = nameOf) {
  const words = [...new Set(fold(query).split(/\s+/).filter(Boolean))];
  if (!words.length) return [];
  const host = (u) => {
    try {
      return new URL(u).hostname;
    } catch {
      return "";
    }
  };
  return entries
    .map((e) => {
      const fields = [fold(e.label), fold(`${e.site ?? ""} ${host(e.url)}`), fold(username(e))];
      let hit = 0, hits = 0, starts = 0;
      for (const w of words) {
        const at = fields.map((f) => f.indexOf(w));
        if (at.some((i) => i >= 0)) hit++;
        for (let k = 0; k < fields.length; k++) {
          if (at[k] < 0) continue;
          hits++;
          if (at[k] === 0 || /[\s.@_+-]/.test(fields[k][at[k] - 1])) starts++;
        }
      }
      return { e, hit, hits, starts };
    })
    .filter((r) => r.hit)
    .sort((a, b) => b.hit - a.hit || b.hits - a.hits || b.starts - a.starts || a.e.label.localeCompare(b.e.label) || username(a.e).localeCompare(username(b.e)))
    .map((r) => r.e);
}

/**
 * The sign-in panel while the owner drives a desktop, in a handoff (`{ handoff: id }`) or after taking
 * it over in the app (`{ vm: name }`). The sign-ins saved for the site open in the desktop's browser
 * come first, any other is found by searching the vault. Each one can sign in by itself (Tandesk
 * opens its page, types and submits), or fill the field the owner tapped in the live view: its
 * username, its password, or all of it and Enter. This device opens the box and posts only what is
 * used; the server types it (signin.ts, fill.ts). While nothing runs it follows the desktop, so
 * opening a site's sign-in page there brings up its sign-ins. `onDone` runs when a sign-in succeeded
 * (a handoff the server then ended); `panel` is hidden once the handoff is over. Renders nothing
 * when the vault has no sign-ins.
 */
export async function mountSignIns(el, target, { toast, onDone, panel = el, manage = true }) {
  const base = target.handoff ? `/handoffs/${enc(target.handoff)}` : `/vms/${enc(target.vm)}`;
  let data;
  try {
    data = await call(`${base}/signin`);
  } catch {
    return;
  }
  if ((!data.any && !data.canCapture) || !el.isConnected) return;
  const me = await localDevice();
  if (!el.isConnected) return;
  const capture = () => {
    const box = el.querySelector('[data-role="capture"]');
    // Saved: the next look at the site repaints its sign-ins, the new one with them.
    if (box && data.canCapture) mountCapture(box, base, data.capture, { toast, onSaved: me ? () => (view = "") : undefined });
  };
  const head = `<div class="vpanel-head">${icon.key}<b class="grow ellipsis">Sign-ins <span class="host" data-role="host"></span></b>${manage ? `<a class="small" href="#/vault">Manage</a>` : ""}</div>`;
  if (!me) {
    panel.hidden = false;
    el.innerHTML = `${head}${data.any ? `<div class="small muted">To use your saved sign-ins here, set up this device ${manage ? `under <a href="#/vault">Sign-ins</a>` : "in the Tandesk app, under Sign-ins"} first.</div>` : ""}<div data-role="capture"></div>`;
    capture();
    return;
  }
  let busy = false;
  /** What runs while busy: the sign-in's id and the button pressed ("sign", or what a fill types). */
  let active = null;
  let step = "";
  let view = "";
  /** The owner's sign-ins that are on, read from the vault at the first search. */
  let rest = null;
  /** The running sign-in this panel follows, which Cancel stops. */
  let following = null;
  let searches = 0;
  /** The sign-in showing its fill buttons: the first one for the site until the owner picks another. */
  let opened = null;
  const viewOf = (d) => JSON.stringify([d.host, d.others, d.entries.map((e) => [e.id, e.label, e.updated_at, e.uses])]);
  const part = (role) => el.querySelector(`[data-role="${role}"]`);
  const say = (s) => {
    step = s ?? "";
    const out = part("step");
    if (out) out.textContent = step;
  };
  // While something runs every button is off, but the one pressed says so and stays bright: a sign-in
  // can take a minute or two (2FA in the live view), and a list of greyed buttons alone reads as broken.
  const lock = (on) =>
    el.querySelectorAll("[data-sign],[data-fill]").forEach((b) => {
      b.disabled = on;
      const sign = b.hasAttribute("data-sign");
      const mine = on && active?.id === b.closest("[data-entry]")?.dataset.entry && active.what === (sign ? "sign" : b.dataset.fill);
      if (mine) b.setAttribute("aria-busy", "true");
      else b.removeAttribute("aria-busy");
      if (sign) b.textContent = mine ? "Signing in…" : "Sign in";
    });
  const row = (e, first) => `<div class="acct${opened === e.id ? " open" : ""}" data-entry="${esc(e.id)}">
      <div class="acct-main">
        ${avatar(e.label)}
        <button type="button" class="acct-name" data-open aria-expanded="${opened === e.id}"><b>${esc(e.label)}</b><span class="small muted">${esc(nameOf(e) || e.site || "")}${e.uses ? ` · used ${e.uses}×` : ""}</span></button>
        <button type="button" class="${first ? "primary" : "tinted"} sm" data-sign>Sign in</button>
      </div>
      <div class="acct-fill">
        <span class="small muted">Or fill the field you tapped in the screen:</span>
        <div class="chips">
          <button type="button" data-fill="username">Username</button>
          <button type="button" data-fill="password">Password</button>
          <button type="button" data-fill="all">All + Enter</button>
        </div>
      </div>
    </div>`;

  // The step sits under the heading: below a long list of sign-ins a phone wouldn't show it.
  el.innerHTML = `${head}
    <div class="row vstep-row"><div class="small vstep grow" data-role="step" aria-live="polite"></div><button type="button" class="sm" data-role="stop" hidden>Cancel</button></div>
    <div class="small muted" data-role="note"></div>
    <div class="accts" data-role="here"></div>
    <input type="search" data-role="q" placeholder="Search all sign-ins" aria-label="Search all sign-ins" autocomplete="off" autocapitalize="off" spellcheck="false">
    <div class="accts" data-role="found"></div>
    <div data-role="capture"></div>`;

  function paintHere() {
    view = viewOf(data);
    // A sign-in saved twice (an import on top of one saved by hand) is one row.
    const here = oneEach(data.entries, nameOf);
    const found = [...el.querySelectorAll('[data-role="found"] [data-entry]')].map((r) => r.dataset.entry);
    if (!here.some((e) => e.id === opened) && !found.includes(opened)) opened = here[0]?.id ?? null;
    part("host").textContent = here.length && data.host ? `· ${data.host}` : "";
    part("note").textContent = here.length
      ? ""
      : `${data.host ? `Nothing saved for ${data.host}. ` : ""}${data.others ? "Search your sign-ins, or open a site's sign-in page in the desktop." : "Open a site's sign-in page in the desktop."}`;
    part("here").innerHTML = here.map((e, i) => row(e, i === 0)).join("");
    part("q").hidden = !data.others;
    panel.hidden = false;
    say(step);
    lock(busy);
    // What the search found leaves out the site's sign-ins, which may have just changed.
    if (part("q").value.trim()) paintFound();
  }

  async function paintFound() {
    const seq = ++searches;
    const query = part("q").value;
    if (!query.trim()) return void (part("found").innerHTML = "");
    if (!rest) {
      part("found").innerHTML = `<span class="small muted">Loading…</span>`;
      try {
        rest = (await call("/vault")).entries.filter((e) => e.enabled);
      } catch (err) {
        if (seq === searches) part("found").textContent = err.message;
        return;
      }
    }
    const draw = () => {
      if (seq !== searches || !el.isConnected) return [];
      const here = new Set(data.entries.flatMap((e) => [e.id, accountOf(e, nameOf)]));
      const list = oneEach(rankSignIns(rest.filter((e) => !here.has(e.id) && !here.has(accountOf(e, nameOf))), query), nameOf);
      const shown = list.slice(0, 6);
      const more = list.length > shown.length ? `<div class="small muted">${list.length - shown.length} more match less of it: add a word to bring the one you want up.</div>` : "";
      part("found").innerHTML = shown.map((e) => row(e, false)).join("") + more || `<span class="small muted">Nothing matches.</span>`;
      lock(busy);
      return shown;
    };
    // The usernames (e-mails mostly) are searched too: this device opens every box once, keeping only the names.
    if (await readAll(draw(), me).catch(() => false)) draw();
    if (await readAll(rest, me).catch(() => false)) draw();
  }

  async function follow(a, label) {
    const id = a.id;
    const token = {};
    followers.set(id, token);
    const mine = () => el.isConnected && followers.get(id) === token;
    try {
      while (mine()) {
        say(a.step);
        stopFor(a.status === "running" ? id : null);
        if (a.status !== "running") {
          // "submitted": the details went in but the site shows no sign of it; its step says what to check.
          if (a.status === "signed_in") {
            toast(`Signed in to ${label}`);
            onDone?.();
          }
          return;
        }
        await new Promise((r) => setTimeout(r, 1000));
        a = await call(`/signins/${enc(id)}`);
      }
    } finally {
      if (followers.get(id) === token) followers.delete(id);
      if (following === id) stopFor(null);
    }
  }

  /** Shows Cancel while the sign-in `id` runs; null hides it. */
  function stopFor(id) {
    const b = part("stop");
    if (following !== id && b) b.disabled = false;
    following = id;
    if (b) b.hidden = !id;
  }

  async function stopRunning() {
    const b = part("stop");
    if (!following || b.disabled) return;
    b.disabled = true;
    say("Stopping the sign-in…");
    try {
      await call(`/signins/${enc(following)}/cancel`, { method: "POST" });
    } catch (err) {
      b.disabled = false;
      say(err.message);
    }
  }

  async function run(work, act) {
    busy = true;
    active = act;
    lock(true);
    try {
      await work();
    } catch (err) {
      say(/operation|decrypt/i.test(err.message) ? COULD_NOT_OPEN : err.message);
    } finally {
      busy = false;
      active = null;
      lock(false);
    }
  }

  const signIn = (entry) =>
    run(async () => {
      say("Opening the password on this device…");
      let secret = await openEntry(entry, me);
      const attempt = await call(`${base}/signin`, { method: "POST", body: { entry: entry.id, username: secret.username, password: secret.password } });
      secret = null;
      await follow(attempt, entry.label);
    }, { id: entry.id, what: "sign" });

  const where = (e) => {
    try {
      return e.site || new URL(e.url).hostname;
    } catch {
      return "";
    }
  };
  const said = (out) => `Filled the ${out.filled.join(" and ")}${out.entered ? " and pressed Enter" : ""}.`;

  const fill = (entry, what) =>
    run(async () => {
      say("Opening it on this device…");
      let secret = await openEntry(entry, me);
      try {
        // A host outside the sign-in's site gets nothing until the owner says yes to it here.
        let host;
        for (;;) {
          const body = { entry: entry.id, what, confirm: host };
          if (what !== "password") body.username = secret.username ?? "";
          if (what !== "username") body.password = secret.password ?? "";
          const out = await call(`${base}/fill`, { method: "POST", body });
          body.username = body.password = undefined;
          if (out.status !== "confirm") {
            say(said(out));
            toast(said(out));
            return;
          }
          const saved = where(entry);
          if (host || !confirm(`The field is on ${out.host}, but ${entry.label} is saved for ${saved || "another site"}. Fill it in there anyway? Only if ${out.host} belongs to the same service.`)) {
            say("Nothing was filled.");
            return;
          }
          host = out.host;
        }
      } finally {
        secret = null;
      }
    }, { id: entry.id, what });

  el.addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b || !el.contains(b)) return;
    if (b.dataset.role === "stop") return void stopRunning();
    const id = b.closest("[data-entry]")?.dataset.entry;
    if (b.hasAttribute("data-open")) {
      opened = opened === id ? null : id;
      for (const r of el.querySelectorAll("[data-entry]")) {
        r.classList.toggle("open", r.dataset.entry === opened);
        r.querySelector("[data-open]").setAttribute("aria-expanded", String(r.dataset.entry === opened));
      }
      return;
    }
    const entry = data.entries.find((e) => e.id === id) ?? rest?.find((e) => e.id === id);
    if (!entry || b.disabled || busy) return;
    if (b.hasAttribute("data-sign")) signIn(entry);
    else if (b.dataset.fill) fill(entry, b.dataset.fill);
  });
  let typing;
  part("q").addEventListener("input", () => (clearTimeout(typing), (typing = setTimeout(paintFound, 200))));
  // Usernames for the rows: this device opens those boxes and keeps only the names.
  const names = async () => (await readAll(data.entries, me).catch(() => false)) && el.isConnected && paintHere();

  paintHere();
  names();
  capture();
  // A sign-in already running here (the page was reloaded, say) is followed, not started again.
  const live = data.attempts?.find((a) => a.status === "running");
  if (live) run(() => follow(live, live.label), { id: live.entry, what: "sign" });

  const timer = setInterval(async () => {
    if (!el.isConnected) return clearInterval(timer);
    if (busy || document.hidden) return;
    try {
      const next = await call(`${base}/signin`);
      if (!el.isConnected) return;
      if (next.ended) {
        clearInterval(timer);
        panel.hidden = true;
        return;
      }
      if (!busy && viewOf(next) !== view) {
        data = next;
        paintHere();
        names();
      }
    } catch {}
  }, 3000);
}

// ---- capturing a sign-in ------------------------------------------------------

/** What a captured sign-in that was saved (or not) says, for a toast. */
export function capturedNote(c) {
  if (!c) return "";
  if (!c.saved) return c.error ?? "The sign-in could not be saved.";
  return `Saved the sign-in for ${c.label}${c.username ? ` (${c.username})` : ""}${c.twofa ? ", the code it asks for stays with you" : ""}.`;
}

/**
 * Capture sign-in: Tandesk watches the desktop's browser while the owner signs in in the live
 * view, then saves the site, its sign-in page, the username and password (sealed for the approved
 * devices on the server) and the steps. Needs no device key here: nothing is opened on this device.
 */
function mountCapture(box, base, first, { toast, onSaved }) {
  let state = first;
  let busy = false;
  let timer = null;
  const tick = (on, what) => `<span class="${on ? "" : "muted"}">${on ? "✓" : "·"} ${what}</span>`;
  function paint() {
    if (!box.isConnected) return clearInterval(timer);
    if (!state?.on) {
      box.innerHTML = `<div class="row vcapture"><span class="small muted grow">Signing in by hand? Tandesk can remember it for next time.</span><button type="button" class="tinted sm" data-cap="start">Capture sign-in</button></div><div class="small" data-role="cap-say" aria-live="polite"></div>`;
    } else {
      box.innerHTML = `<div class="stack vcapture">
        <div class="small"><b>Capturing${state.host ? ` · ${esc(state.host)}` : ""}</b>: sign in in the screen as usual, then tap Save. Codes and captchas are yours alone; Tandesk keeps no code.</div>
        <div class="small chips">${tick(state.username, "username")} ${tick(state.password, "password")}${state.twofa ? ` ${tick(true, "code asked")}` : ""}</div>
        <div class="row"><button type="button" class="primary sm" data-cap="save"${state.password ? "" : " disabled"}>Save sign-in</button><button type="button" class="sm" data-cap="cancel">Cancel</button></div>
        <div class="small" data-role="cap-say" aria-live="polite"></div>
      </div>`;
    }
    box.querySelectorAll("[data-cap]").forEach((b) => (b.disabled ||= busy));
  }
  const say = (s) => {
    const out = box.querySelector('[data-role="cap-say"]');
    if (out) out.textContent = s;
  };
  async function poll() {
    if (!box.isConnected) return clearInterval(timer);
    if (busy || document.hidden) return;
    try {
      const next = await call(`${base}/signin`);
      if (next.ended) {
        clearInterval(timer);
        state = null;
        return void (box.innerHTML = "");
      }
      if (JSON.stringify(next.capture) !== JSON.stringify(state)) {
        state = next.capture;
        paint();
      }
    } catch {}
  }
  async function act(action) {
    busy = true;
    paint();
    try {
      const out = await call(`${base}/capture`, { method: "POST", body: { action } });
      if (action === "start") state = out;
      else state = null;
      busy = false;
      paint();
      if (action === "save") {
        const note = capturedNote(out);
        say(note);
        toast?.(note);
        onSaved?.();
      }
    } catch (err) {
      busy = false;
      paint();
      say(err.message);
    }
  }
  box.addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-cap]");
    if (b && !b.disabled && !busy) act(b.dataset.cap);
  });
  paint();
  timer = setInterval(poll, 2000);
}
