// The sign-in vault in the app: this device's keys (IndexedDB, non-extractable), the Settings
// section (the sign-ins with search, editing and tidying up, and importing a password export), and
// the "Sign in …" and "Fill …" buttons while the owner drives a desktop. Usernames and passwords exist in
// plaintext only on this device: to seal them, to show usernames, and for the moment of handing one
// to the server to type.
import { fingerprint, makeDeviceKeys, open, seal, signApproval } from "/vault-crypto.js";
import { duplicates, makePrint, newId, planImport, readExport, saveImport } from "/vault-import.js";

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

// ---- Settings → Sign-in vault ------------------------------------------------

/** What the list of sign-ins shows; kept while the section is drawn again after a change. */
const look = { q: "", filter: "all", limit: 100, picked: new Set() };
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
const FILTERS = [["all", "All"], ["dupes", "Possible duplicates"], ["off", "Turned off"], ["closed", "Can't open here"]];
const BADGE = { keep: "suggested to keep", copy: "same password", differs: "different password" };
const LINE = `style="border-top:1px solid var(--line);padding-top:8px"`;

export async function renderVault(el, ctx, redraw = false) {
  const { toast, confirmButton, action } = ctx;
  if (!redraw) Object.assign(look, { q: "", filter: "all", limit: 100, picked: new Set() });
  const [v, me0] = await Promise.all([call("/vault"), localDevice()]);
  let me = me0;
  const mine = me && v.devices.find((d) => d.id === me.id);
  if (me && !mine) {
    await forgetLocal();
    me = null;
  }
  const approvedMe = mine?.status === "approved";
  const approved = v.devices.filter((d) => d.status === "approved");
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
  el.innerHTML = `
    ${imported ? `<div class="card alert stack" id="vault-notice">
      <b>Now delete the exported file</b>
      <div class="small">“${esc(imported)}” holds your passwords in plain text. Delete it from this device and empty the trash (on iPhone: Files → Recently Deleted). Tandesk keeps only the encrypted copies.</div>
      <div class="row"><button id="vault-notice-done">Done, it's deleted</button></div>
    </div>` : ""}
    <div class="card stack">
      <div class="small muted">Usernames and passwords are encrypted on your device for the keys of your approved devices; Tandesk keeps only ciphertext it can't open, plus each sign-in's name and page address. When you drive a desktop (Claude asked for a hand, or you took it over), tap <b>Sign in …</b> for the account you want: this device opens the password, Tandesk types it into the desktop's browser and forgets it. Claude's screen and browser tools stay off meanwhile. 2FA and captchas stay yours, in the live view.</div>
      <div class="row" ${LINE}>
        <div class="grow">${mine ? `This device: <b>${esc(mine.name)}</b> ${approvedMe ? "" : `<span class="badge">waiting for approval</span>`}<div class="small muted mono" data-fp="${esc(mine.id)}"></div>` : "This device has no vault key yet."}</div>
        ${mine ? "" : `<button class="primary" id="vault-setup">Set up this device</button>`}
      </div>
      ${mine && !approvedMe ? `<div class="small" style="color:var(--warn)">Open Settings on a device that already has vault access and approve this one there. Check that it shows the same code as above.</div>` : ""}
      <div class="stack" ${LINE}>
        <b class="small">Devices</b>
        ${v.devices.map((d) => `<div class="row">
          <span class="grow ellipsis">${esc(d.name)}${d.id === me?.id ? " (this one)" : ""} ${d.status === "pending" ? `<span class="badge">pending</span>` : ""}
            <div class="small muted"><span class="mono" data-fp="${esc(d.id)}"></span> · added ${ago(d.created_at)}${d.last_used_at ? ` · used ${ago(d.last_used_at)}` : ""}</div></span>
          ${d.status === "pending" && approvedMe ? `<button class="primary" data-approve-dev="${esc(d.id)}">Approve</button>` : ""}
          <button data-del-dev="${esc(d.id)}">Remove</button>
        </div>`).join("") || `<div class="muted small">No devices yet.</div>`}
      </div>
      <div class="stack" ${LINE}>
        <div class="row"><b class="small grow">Sign-ins${v.entries.length ? ` (${v.entries.length})` : ""}</b>${approvedMe ? `<button id="vault-new">Add</button>` : ""}</div>
        <div id="vault-add" hidden></div>
        ${v.entries.length ? `<div class="row">
          <input id="vault-q" style="flex:1 1 12em;min-width:0" type="search" placeholder="Search by name, site${approvedMe ? " or username" : ""}" autocomplete="off" spellcheck="false" value="${esc(look.q)}">
          <select id="vault-filter" style="width:auto;flex:none" aria-label="Show"></select>
        </div>
        <div class="row small">
          <button id="vault-pick-all"></button>
          <button id="vault-pick-copies" hidden></button>
          <button id="vault-pick-none" hidden>Clear selection</button>
          <button id="vault-del" hidden></button>
        </div>
        <div class="small muted" id="vault-status"></div>
        <div id="vault-rows"></div>
        <button id="vault-more" hidden></button>` : `<div class="muted small">No passwords saved yet.</div>`}
      </div>
      ${approvedMe ? `<div class="stack" ${LINE}>
        <b class="small">Import passwords</b>
        <div class="small muted">Export them from Chrome (Password Manager → Settings → Export passwords) and pick the file here; other CSV files with url, username and password columns work too. The file is read and encrypted on this device: Tandesk gets the encrypted sign-ins and their page addresses, nothing else from it.</div>
        <input id="vault-file" type="file" accept=".csv,text/csv">
        <div class="stack" id="vault-plan"></div>
      </div>` : ""}
      ${hist.length ? `<div class="stack" ${LINE}><b class="small">Recent sign-ins</b>
        <ul class="list">${hist.map((h) => `<li><span class="small muted" style="flex:none;width:72px">${ago(h.started_at)}</span><span class="grow"><b>${esc(h.label)}</b> on ${esc(h.vm)} · ${esc(h.status.replace("_", " "))}<div class="small muted">${esc(h.step)}</div></span></li>`).join("")}</ul></div>` : ""}
      ${v.recipes?.length ? `<div class="stack" ${LINE}><b class="small">Learned sign-in steps</b>
        <div class="small muted">For sites without built-in steps, Tandesk works out which fields and buttons to use and keeps them here, never what was typed. If a site's sign-in keeps failing, forget its steps.</div>
        ${v.recipes.map((r) => `<div class="row">
          <span class="grow ellipsis"><b>${esc(r.domain)}</b><div class="small muted">${Number(r.steps)} steps, ${r.source === "claude" ? "worked out by Claude" : "found by rules"} · used ${Number(r.runs)}×${r.fails ? ` · relearned ${Number(r.fails)}×` : ""}${r.last_ok_at ? ` · last signed in ${ago(r.last_ok_at)}` : ""}</div></span>
          <button data-forget="${esc(r.domain)}">Forget</button>
        </div>`).join("")}
      </div>` : ""}
    </div>`;

  for (const f of el.querySelectorAll("[data-fp]")) {
    const d = v.devices.find((x) => x.id === f.dataset.fp);
    if (d) fingerprint(d).then((fp) => (f.textContent = fp));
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
    if (bad) throw new Error(`This device can't open ${plural(bad, "sign-in")}, so it can't pass them on. Approve from a device that can, or delete them (Show: Can't open here).`);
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
  /** The row being edited; the list is drawn again once it's closed. */
  let editing = null;
  const groupOf = (e) => `${e.site}\n${nameOf(e).trim().toLowerCase()}`;

  function paint() {
    if (!rows || editing) return;
    const groups = approvedMe ? duplicates(v.entries.map((e) => ({ ...e, ...readOf(e) }))) : [];
    const role = new Map();
    for (const g of groups) {
      role.set(g.keep.id, "keep");
      for (const o of g.others) role.set(o.id, o.print === g.keep.print ? "copy" : "differs");
    }
    copies = groups.flatMap((g) => g.copies.map((c) => c.id));
    const count = { all: v.entries.length, dupes: role.size, off: v.entries.filter((e) => !e.enabled).length, closed: v.entries.filter((e) => readOf(e)?.fail).length };
    if (!count[look.filter]) look.filter = "all";
    el.querySelector("#vault-filter").innerHTML = FILTERS.filter(([k]) => k === "all" || count[k])
      .map(([k, t]) => `<option value="${k}"${k === look.filter ? " selected" : ""}>${t} (${count[k]})</option>`)
      .join("");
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
          const head = look.filter === "dupes" && (i === 0 || groupOf(shown[i - 1]) !== groupOf(e)) ? `<div class="small muted" style="margin-top:10px">${esc(e.site)}${r?.username ? ` · ${esc(r.username)}` : ""}</div>` : "";
          return `${head}<div class="row" data-row="${esc(e.id)}" style="flex-wrap:nowrap;padding:4px 0">
            <input type="checkbox" data-pick="${esc(e.id)}"${look.picked.has(e.id) ? " checked" : ""} aria-label="Select">
            <div class="grow">
              <div style="display:flex;flex-wrap:wrap;column-gap:6px"><b class="ellipsis" style="max-width:100%">${esc(e.label)}</b>${r?.username ? ` <span class="muted ellipsis" style="max-width:100%">${esc(r.username)}</span>` : ""}</div>
              <div class="small muted ellipsis">${role.has(e.id) ? `<span class="badge">${BADGE[role.get(e.id)]}</span> ` : ""}${r?.fail ? `<span class="badge">can't open here</span> ` : ""}${esc(e.url ?? platformName(e.platform))}</div>
            </div>
            <label class="small"><input type="checkbox" data-on="${esc(e.id)}"${e.enabled ? " checked" : ""}> On</label>
            ${approvedMe ? `<button data-edit="${esc(e.id)}">Edit</button>` : ""}
          </div>`;
        })
        .join("") || `<div class="muted small">Nothing matches.</div>`;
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
    c.textContent = `Select duplicates with the same password (${copies.length})`;
    el.querySelector("#vault-pick-none").hidden = !look.picked.size;
    const del = el.querySelector("#vault-del");
    del.hidden = !look.picked.size;
    del.textContent = del.dataset.label = `Delete ${look.picked.size} selected`;
  }

  if (rows) {
    const q = el.querySelector("#vault-q");
    let typing;
    q.addEventListener("input", () => {
      clearTimeout(typing);
      typing = setTimeout(() => ((look.q = q.value), (look.limit = 100), paint()), 150);
    });
    el.querySelector("#vault-filter").addEventListener("change", (ev) => ((look.filter = ev.target.value), (look.limit = 100), paint()));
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
    rows.addEventListener("change", async (ev) => {
      const t = ev.target;
      if (t.dataset.pick) {
        if (t.checked) look.picked.add(t.dataset.pick);
        else look.picked.delete(t.dataset.pick);
        return bulk();
      }
      const e = byId.get(t.dataset.on);
      if (!e) return;
      try {
        await call(`/vault/entries/${enc(e.id)}/enabled`, { method: "POST", body: { on: t.checked } });
        e.enabled = t.checked ? 1 : 0;
        toast(t.checked ? "Sign-in on" : "Sign-in off");
      } catch (err) {
        t.checked = !t.checked;
        toast(err.message);
      }
    });
    rows.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-edit]");
      if (b) edit(byId.get(b.dataset.edit), b.closest("[data-row]"), b).catch((err) => toast(err.message));
    });
  }

  // ---- adding and editing one ---------------------------------------------------

  const formHtml = (e, username = "") => `<form class="stack" autocomplete="off" style="padding:8px 0">
    <b class="small">${e ? `Edit ${esc(e.label)}` : "Add a sign-in"}</b>
    <select name="platform"${e ? " disabled" : ""}>${v.platforms.map((p) => `<option value="${esc(p.id)}"${e?.platform === p.id ? " selected" : ""}>${esc(p.name)}</option>`).join("")}<option value="other"${e?.platform === "other" ? " selected" : ""}>Other site…</option></select>
    <input name="url" type="url" placeholder="Sign-in page, https://…" spellcheck="false" value="${esc(e?.url ?? "")}">
    <input name="label" placeholder="Name (optional), e.g. Google · work" maxlength="60" value="${esc(e?.label ?? "")}">
    <input name="username" placeholder="E-mail or username" autocomplete="off" spellcheck="false" autocapitalize="off" value="${esc(username)}">
    <input name="password" type="password" placeholder="${e ? "New password, or leave empty to keep it" : "Password"}" autocomplete="new-password"${e ? "" : " required"}>
    <div class="small muted">Encrypted here for: ${approved.map((d) => esc(d.name)).join(", ")}.</div>
    <div class="row"><button class="primary">Save</button><button type="button" data-cancel>Cancel</button>${e ? `<span class="grow"></span><button type="button" data-delete>Delete</button>` : ""}</div>
  </form>`;

  function bindForm(form, old, close) {
    const f = form.elements;
    const showUrl = () => {
      const other = f.platform.value === "other";
      f.url.hidden = !other;
      f.url.required = other;
    };
    f.platform.addEventListener("change", showUrl);
    showUrl();
    form.querySelector("[data-cancel]").addEventListener("click", close);
    if (old) {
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
    editing.row.hidden = false;
    editing = null;
  }

  async function edit(e, row, button) {
    if (!e || !row) return;
    closeEdit();
    button.disabled = true;
    try {
      if (!readOf(e)) await readAll([e], me);
    } finally {
      button.disabled = false;
    }
    const r = readOf(e);
    row.hidden = true;
    row.insertAdjacentHTML("afterend", formHtml(e, r?.username ?? ""));
    const form = row.nextElementSibling;
    editing = { row, form };
    if (!r || r.fail) Object.assign(form.elements.password, { required: true, placeholder: "Password (this device can't open the saved one)" });
    bindForm(form, e, () => (closeEdit(), paint()));
    form.elements.label.focus();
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

// ---- while the owner drives: "Sign in …" -----------------------------------------

/** The one panel following each sign-in attempt: a panel mounted again (the page re-rendered) takes over. */
const followers = new Map();

/**
 * Sign-in buttons while the owner drives a desktop, in a handoff (`{ handoff: id }`) or after taking
 * it over in the app (`{ vm: name }`): the saved sign-ins for the site open in the desktop's
 * browser, one button per account. The owner can also pick from all the others, folded away. While
 * nothing runs it follows the desktop, so opening a site's sign-in page there brings up its buttons.
 * `onDone` runs when a sign-in succeeded (a handoff the server then ended). Renders nothing when
 * the vault has no sign-ins.
 */
export async function mountSignIn(el, target, { toast, onDone, settingsLink = true }) {
  const path = target.handoff ? `/handoffs/${enc(target.handoff)}/signin` : `/vms/${enc(target.vm)}/signin`;
  let data;
  try {
    data = await call(path);
  } catch {
    return;
  }
  if (!data.any) return;
  const me = await localDevice();
  if (!me) {
    el.innerHTML = `<div class="small muted">Sign in from the vault: set up this device${settingsLink ? ` in <a href="#/settings">Settings → Sign-in vault</a>` : " in the Tandesk app (Settings → Sign-in vault)"} first.</div>`;
    return;
  }
  let busy = false;
  let step = "";
  let view = "";
  /** The owner's other sign-ins, read from the vault when that list is first opened. */
  let rest = null;
  const viewOf = (d) => JSON.stringify([d.host, d.others, d.entries.map((e) => [e.id, e.label, e.updated_at])]);
  const say = (s) => {
    step = s ?? "";
    const out = el.querySelector("#sign-step");
    if (out) out.textContent = step;
  };
  const lock = (on) => el.querySelectorAll("[data-sign]").forEach((b) => (b.disabled = on));
  /** A button's text: with more accounts on the site, the username tells them apart. */
  const text = (e, all) => {
    const u = nameOf(e);
    if (all.length < 2 || !u) return `Sign in to ${e.label}`;
    const twin = all.some((x) => x !== e && nameOf(x).toLowerCase() === u.toLowerCase());
    return `Sign in as ${u}${twin ? ` (${e.label})` : ""}`;
  };

  function render() {
    view = viewOf(data);
    const wasOpen = el.querySelector("#sign-more")?.open ?? false;
    const q = el.querySelector("#sign-filter")?.value ?? "";
    const here = data.entries;
    const only = here.length === 1 ? nameOf(here[0]) : "";
    el.innerHTML = `<div class="stack">
      ${here.length > 1 ? `<div class="small muted">${here.length} accounts for ${esc(data.host)}:</div>` : ""}
      ${here.length
        ? `<div class="row">${here.map((e, i) => `<button data-sign="${esc(e.id)}"${i === 0 ? ` class="primary"` : ""}>${esc(text(e, here))}</button>`).join("")}</div>${only ? `<div class="small muted">as ${esc(only)}</div>` : ""}`
        : `<div class="small muted">${data.host ? `No saved sign-in for ${esc(data.host)}. ` : ""}Open the site's sign-in page in the desktop and your saved sign-ins show up here.</div>`}
      ${data.others ? `<details id="sign-more"${wasOpen ? " open" : ""}><summary class="small">${here.length ? "Other" : "All"} saved sign-ins (${data.others})</summary>
        <div class="stack" style="margin-top:8px">
          <input id="sign-filter" type="search" placeholder="Filter by name or site" autocomplete="off" spellcheck="false" value="${esc(q)}">
          <div class="row" id="sign-rest"></div>
          <div class="small muted" id="sign-rest-more"></div>
        </div>
      </details>` : ""}
      <div class="small muted" id="sign-step"></div>
    </div>`;
    say(step);
    el.querySelector("#sign-more")?.addEventListener("toggle", (ev) => ev.target.open && paintRest());
    let typing;
    el.querySelector("#sign-filter")?.addEventListener("input", () => (clearTimeout(typing), (typing = setTimeout(paintRest, 200))));
    if (wasOpen) paintRest();
    lock(busy);
  }

  async function paintRest() {
    if (!el.querySelector("#sign-rest")) return;
    if (!rest) {
      el.querySelector("#sign-rest").innerHTML = `<span class="small muted">Loading…</span>`;
      try {
        rest = (await call("/vault")).entries.filter((e) => e.enabled);
      } catch (err) {
        const out = el.querySelector("#sign-rest");
        if (out) out.textContent = err.message;
        return;
      }
    }
    const here = new Set(data.entries.map((e) => e.id));
    const words = (el.querySelector("#sign-filter")?.value ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = rest
      .filter((e) => !here.has(e.id) && words.every((w) => `${e.label} ${e.url ?? ""} ${e.site ?? ""} ${nameOf(e)}`.toLowerCase().includes(w)))
      .sort((a, b) => a.label.localeCompare(b.label) || nameOf(a).localeCompare(nameOf(b)));
    const max = words.length ? 30 : 12;
    const shown = list.slice(0, max);
    const draw = () => {
      const out = el.querySelector("#sign-rest");
      if (!out) return;
      out.innerHTML = shown.map((e) => `<button data-sign="${esc(e.id)}">${esc(e.label)}${nameOf(e) ? ` · ${esc(nameOf(e))}` : ""}</button>`).join("") || `<span class="small muted">Nothing matches.</span>`;
      el.querySelector("#sign-rest-more").textContent = list.length > max ? `${list.length - max} more: type to narrow them down.` : "";
      lock(busy);
    };
    draw();
    if (await readAll(shown, me).catch(() => false)) draw();
  }

  async function follow(a, label) {
    const id = a.id;
    const token = {};
    followers.set(id, token);
    const mine = () => el.isConnected && followers.get(id) === token;
    try {
      while (mine()) {
        say(a.step);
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
    }
  }

  async function run(work) {
    busy = true;
    lock(true);
    try {
      await work();
    } catch (err) {
      say(/operation|decrypt/i.test(err.message) ? "This device could not open that password (it was saved for other devices or changed). Save it again in Settings." : err.message);
    } finally {
      busy = false;
      lock(false);
    }
  }

  function signIn(entry) {
    if (busy || !entry) return;
    run(async () => {
      say("Opening the password on this device…");
      let secret = await openEntry(entry, me);
      const attempt = await call(path, { method: "POST", body: { entry: entry.id, username: secret.username, password: secret.password } });
      secret = null;
      await follow(attempt, entry.label);
    });
  }

  el.addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-sign]");
    if (b && !b.disabled) signIn(data.entries.find((e) => e.id === b.dataset.sign) ?? rest?.find((e) => e.id === b.dataset.sign));
  });
  // Usernames for the buttons: this device opens those boxes and keeps only the names.
  const names = async () => (await readAll(data.entries, me).catch(() => false)) && el.isConnected && render();

  render();
  names();
  // A sign-in already running here (the page was reloaded, say) is followed, not started again.
  const live = data.attempts?.find((a) => a.status === "running");
  if (live) run(() => follow(live, live.label));

  const timer = setInterval(async () => {
    if (!el.isConnected) return clearInterval(timer);
    if (busy || document.hidden || document.activeElement === el.querySelector("#sign-filter")) return;
    try {
      const next = await call(path);
      if (next.ended) return clearInterval(timer);
      if (!busy && el.isConnected && viewOf(next) !== view) {
        data = next;
        render();
        names();
      }
    } catch {}
  }, 3000);
}

/**
 * Filling by hand, in the panel under the live view while the owner drives: for each sign-in saved
 * for the site open in the desktop, and any other the owner finds by searching the vault, buttons
 * that type its username, its password, or both and Enter, into the field the owner tapped there.
 * This device opens the box and posts only what is filled; the server types it (fill.ts). `panel`
 * is shown while there is something to offer. Renders nothing without sign-ins or this device's keys.
 */
export async function mountFill(el, target, { toast, panel = el }) {
  const base = target.handoff ? `/handoffs/${enc(target.handoff)}` : `/vms/${enc(target.vm)}`;
  let data;
  try {
    data = await call(`${base}/signin`);
  } catch {
    return;
  }
  const me = data.any ? await localDevice() : null;
  if (!me || !el.isConnected) return;
  let busy = false;
  let view = "";
  /** All the owner's sign-ins, read from the vault at the first search. */
  let rest = null;
  let searches = 0;
  const viewOf = (d) => JSON.stringify([d.host, d.others, d.entries.map((e) => [e.id, e.label, e.updated_at])]);
  const part = (role) => el.querySelector(`[data-role="${role}"]`);
  const say = (s) => {
    const out = part("step");
    if (out) out.textContent = s ?? "";
  };
  const lock = (on) => el.querySelectorAll("[data-fill]").forEach((b) => (b.disabled = on));
  const row = (e, first) => `<div class="fill-row" data-entry="${esc(e.id)}">
      <div class="ellipsis small"><b>${esc(e.label)}</b>${nameOf(e) ? ` · ${esc(nameOf(e))}` : ""}</div>
      <div class="fill-keys">
        <button type="button" data-fill="username">Fill username</button>
        <button type="button" data-fill="password">Fill password</button>
        <button type="button" data-fill="all"${first ? ` class="primary"` : ""}>Fill all + Enter</button>
      </div>
    </div>`;

  el.innerHTML = `<div class="stack">
      <div class="small muted" data-role="head"></div>
      <div class="stack" data-role="here"></div>
      ${data.others ? `<input type="search" data-role="q" placeholder="Search the vault" aria-label="Search the vault" autocomplete="off" autocapitalize="off" spellcheck="false">
      <div class="stack" data-role="found"></div>` : ""}
      <div class="small muted" data-role="step" aria-live="polite"></div>
    </div>`;

  function paintHere() {
    view = viewOf(data);
    const here = data.entries;
    part("head").textContent = here.length
      ? "Tap a field in the screen, then fill it from the vault."
      : `${data.host ? `No saved sign-in for ${data.host}. ` : ""}Search the vault, tap a field in the screen, then fill it.`;
    part("here").innerHTML = here.map((e, i) => row(e, i === 0)).join("");
    panel.hidden = !(here.length || data.others);
    lock(busy);
  }

  async function paintFound() {
    const seq = ++searches;
    const out = part("found");
    if (!out) return;
    const words = (part("q")?.value ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return void (out.innerHTML = "");
    if (!rest) {
      out.innerHTML = `<span class="small muted">Loading…</span>`;
      try {
        rest = (await call("/vault")).entries.filter((e) => e.enabled);
      } catch (err) {
        if (seq === searches) out.textContent = err.message;
        return;
      }
    }
    const here = new Set(data.entries.map((e) => e.id));
    const list = rest
      .filter((e) => !here.has(e.id) && words.every((w) => `${e.label} ${e.url ?? ""} ${e.site ?? ""} ${nameOf(e)}`.toLowerCase().includes(w)))
      .sort((a, b) => a.label.localeCompare(b.label) || nameOf(a).localeCompare(nameOf(b)));
    const shown = list.slice(0, 6);
    const draw = () => {
      if (seq !== searches || !el.isConnected) return;
      const more = list.length > shown.length ? `<div class="small muted">${list.length - shown.length} more: type more to narrow them down.</div>` : "";
      part("found").innerHTML = shown.map((e) => row(e, false)).join("") + more || `<span class="small muted">Nothing matches.</span>`;
      lock(busy);
    };
    draw();
    if (await readAll(shown, me).catch(() => false)) draw();
  }

  const where = (e) => {
    try {
      return e.site || new URL(e.url).hostname;
    } catch {
      return "";
    }
  };
  const said = (out) => `Filled the ${out.filled.join(" and ")}${out.entered ? " and pressed Enter" : ""}.`;

  async function fill(entry, what) {
    busy = true;
    lock(true);
    say("Opening it on this device…");
    let secret = null;
    try {
      secret = await openEntry(entry, me);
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
    } catch (err) {
      say(/operation|decrypt/i.test(err.message) ? "This device could not open that password (it was saved for other devices or changed). Save it again in Settings." : err.message);
    } finally {
      secret = null;
      busy = false;
      lock(false);
    }
  }

  el.addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-fill]");
    if (!b || b.disabled || busy) return;
    const id = b.closest("[data-entry]")?.dataset.entry;
    const entry = data.entries.find((e) => e.id === id) ?? rest?.find((e) => e.id === id);
    if (entry) fill(entry, b.dataset.fill);
  });
  let typing;
  part("q")?.addEventListener("input", () => (clearTimeout(typing), (typing = setTimeout(paintFound, 200))));
  // Usernames for the rows: this device opens those boxes and keeps only the names.
  const names = async () => (await readAll(data.entries, me).catch(() => false)) && el.isConnected && paintHere();

  paintHere();
  names();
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
