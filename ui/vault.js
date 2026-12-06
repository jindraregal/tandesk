// The sign-in vault in the app: this device's keys (IndexedDB, non-extractable), the Settings
// section, and the "Sign in to …" buttons in a handoff. Passwords exist in plaintext only here,
// for the moment of sealing or of handing one to the server to type.
import { fingerprint, makeDeviceKeys, open, seal, signApproval } from "/vault-crypto.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ago = (ms) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
};
const newId = () => `ent_${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(36).padStart(2, "0")).join("").slice(0, 16)}`;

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

async function openEntry(entry, me) {
  const box = await call(`/vault/sealed/${encodeURIComponent(entry.id)}?device=${encodeURIComponent(me.id)}`);
  return open(entry, me.id, me.ecdh, box);
}

// ---- Settings → Sign-in vault ------------------------------------------------

export async function renderVault(el, { toast, confirmButton, action }) {
  const [v, me0] = await Promise.all([call("/vault"), localDevice()]);
  let me = me0;
  const mine = me && v.devices.find((d) => d.id === me.id);
  if (me && !mine) {
    await forgetLocal();
    me = null;
  }
  const approvedMe = mine?.status === "approved";
  const approved = v.devices.filter((d) => d.status === "approved");
  const label = (p) => v.platforms.find((x) => x.id === p)?.name ?? "Other site";
  const hist = v.history.slice(0, 15);
  el.innerHTML = `
    <div class="card stack">
      <div class="small muted">Passwords are encrypted on your device for the keys of your approved devices; Tandesk keeps only ciphertext it can't open. When Claude asks for a hand, open the handoff and tap <b>Sign in to …</b>: this device opens the password, Tandesk types it into the desktop's browser and forgets it. Claude's screen and browser tools stay off meanwhile. 2FA and captchas stay yours, in the live view.</div>
      <div class="row" style="border-top:1px solid var(--line);padding-top:8px">
        <div class="grow">${mine ? `This device: <b>${esc(mine.name)}</b> ${approvedMe ? "" : `<span class="badge">waiting for approval</span>`}<div class="small muted mono" data-fp="${esc(mine.id)}"></div>` : "This device has no vault key yet."}</div>
        ${mine ? "" : `<button class="primary" id="vault-setup">Set up this device</button>`}
      </div>
      ${mine && !approvedMe ? `<div class="small" style="color:var(--warn)">Open Settings on a device that already has vault access and approve this one there. Check that it shows the same code as above.</div>` : ""}
      <div class="stack" style="border-top:1px solid var(--line);padding-top:8px">
        <b class="small">Devices</b>
        ${v.devices.map((d) => `<div class="row">
          <span class="grow ellipsis">${esc(d.name)}${d.id === me?.id ? " (this one)" : ""} ${d.status === "pending" ? `<span class="badge">pending</span>` : ""}
            <div class="small muted"><span class="mono" data-fp="${esc(d.id)}"></span> · added ${ago(d.created_at)}${d.last_used_at ? ` · used ${ago(d.last_used_at)}` : ""}</div></span>
          ${d.status === "pending" && approvedMe ? `<button class="primary" data-approve-dev="${esc(d.id)}">Approve</button>` : ""}
          <button data-del-dev="${esc(d.id)}">Remove</button>
        </div>`).join("") || `<div class="muted small">No devices yet.</div>`}
      </div>
      <div class="stack" style="border-top:1px solid var(--line);padding-top:8px">
        <b class="small">Sign-ins</b>
        ${v.entries.map((e) => `<div class="row">
          <span class="grow ellipsis"><b>${esc(e.label)}</b> <span class="small muted">${esc(label(e.platform))}${e.url ? ` · ${esc(e.url)}` : ""}</span></span>
          <label class="small"><input type="checkbox" data-on="${esc(e.id)}" ${e.enabled ? "checked" : ""}> On</label>
          ${approvedMe ? `<button data-replace="${esc(e.id)}">New password</button>` : ""}
          <button data-del-entry="${esc(e.id)}">Delete</button>
        </div>`).join("") || `<div class="muted small">No passwords saved yet.</div>`}
      </div>
      ${approvedMe ? `<form class="stack" id="vault-add" style="border-top:1px solid var(--line);padding-top:8px" autocomplete="off">
        <input type="hidden" name="id">
        <b class="small" id="vault-add-title">Add a password</b>
        <select name="platform">${v.platforms.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}<option value="other">Other site…</option></select>
        <input name="url" type="url" placeholder="Sign-in page, https://…" hidden spellcheck="false">
        <input name="label" placeholder="Name (optional), e.g. Google · work" maxlength="60">
        <input name="username" placeholder="E-mail or username" autocomplete="off" spellcheck="false" autocapitalize="off">
        <input name="password" type="password" placeholder="Password" autocomplete="new-password" required>
        <div class="small muted">Encrypted here for: ${approved.map((d) => esc(d.name)).join(", ")}.</div>
        <div class="row"><button class="primary">Save</button><button type="button" id="vault-cancel" hidden>Cancel</button></div>
      </form>` : ""}
      ${hist.length ? `<div class="stack" style="border-top:1px solid var(--line);padding-top:8px"><b class="small">Recent sign-ins</b>
        <ul class="list">${hist.map((h) => `<li><span class="small muted" style="flex:none;width:72px">${ago(h.started_at)}</span><span class="grow"><b>${esc(h.label)}</b> on ${esc(h.vm)} · ${esc(h.status.replace("_", " "))}<div class="small muted">${esc(h.step)}</div></span></li>`).join("")}</ul></div>` : ""}
      ${v.recipes?.length ? `<div class="stack" style="border-top:1px solid var(--line);padding-top:8px"><b class="small">Learned sign-in steps</b>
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
  el.querySelector("#vault-setup")?.addEventListener("click", action(async () => {
    const name = prompt("Name this device", deviceName());
    if (!name) return;
    const d = await setUpDevice(name);
    toast(d.status === "approved" ? "This device holds the vault key" : "Set up. Approve it from a device that has vault access.");
    renderVault(el, { toast, confirmButton, action });
  }));
  el.querySelectorAll("[data-approve-dev]").forEach((b) => b.addEventListener("click", action(async () => {
    const d = v.devices.find((x) => x.id === b.dataset.approveDev);
    if (!confirm(`Approve "${d.name}"? It must show the code ${await fingerprint(d)}.`)) return;
    const sealed = {};
    for (const e of v.entries) sealed[e.id] = await seal(e, d, await openEntry(e, me));
    await call(`/vault/devices/${d.id}/approve`, { method: "POST", body: { by: me.id, signature: await signApproval(me.ecdsa, d), sealed } });
    toast(`${d.name} approved`);
    renderVault(el, { toast, confirmButton, action });
  })));
  el.querySelectorAll("[data-del-dev]").forEach((b) => confirmButton(b, "Press again to remove", async () => {
    await call(`/vault/devices/${b.dataset.delDev}`, { method: "DELETE" });
    if (b.dataset.delDev === me?.id) await forgetLocal();
    toast("Device removed");
    renderVault(el, { toast, confirmButton, action });
  }));
  el.querySelectorAll("[data-on]").forEach((c) => c.addEventListener("change", action(async () => {
    await call(`/vault/entries/${c.dataset.on}/enabled`, { method: "POST", body: { on: c.checked } });
    toast(c.checked ? "Sign-in on" : "Sign-in off");
  })));
  el.querySelectorAll("[data-forget]").forEach((b) => confirmButton(b, "Press again to forget", async () => {
    await call(`/vault/recipes/${encodeURIComponent(b.dataset.forget)}`, { method: "DELETE" });
    toast("Forgotten");
    renderVault(el, { toast, confirmButton, action });
  }));
  el.querySelectorAll("[data-del-entry]").forEach((b) => confirmButton(b, "Press again to delete", async () => {
    await call(`/vault/entries/${b.dataset.delEntry}`, { method: "DELETE" });
    toast("Deleted");
    renderVault(el, { toast, confirmButton, action });
  }));

  const form = el.querySelector("#vault-add");
  if (!form) return;
  const platform = form.elements.platform;
  const showUrl = () => (form.elements.url.hidden = platform.value !== "other", (form.elements.url.required = platform.value === "other"));
  platform.addEventListener("change", showUrl);
  el.querySelectorAll("[data-replace]").forEach((b) => b.addEventListener("click", () => {
    const e = v.entries.find((x) => x.id === b.dataset.replace);
    Object.assign(form.elements.id, { value: e.id });
    platform.value = e.platform;
    platform.disabled = true;
    form.elements.url.value = e.url ?? "";
    form.elements.url.disabled = true;
    form.elements.label.value = e.label;
    showUrl();
    el.querySelector("#vault-add-title").textContent = `New password for ${e.label}`;
    el.querySelector("#vault-cancel").hidden = false;
    form.elements.username.focus();
  }));
  el.querySelector("#vault-cancel").addEventListener("click", () => renderVault(el, { toast, confirmButton, action }));
  form.addEventListener("submit", action(async (ev) => {
    ev.preventDefault();
    const f = form.elements;
    const entry = { id: f.id.value || newId(), platform: platform.value, url: platform.value === "other" ? new URL(f.url.value).href : null };
    // Seal for the devices approved right now; the server refuses if that list changed meanwhile.
    const fresh = (await call("/vault")).devices.filter((d) => d.status === "approved");
    const sealed = {};
    for (const d of fresh) sealed[d.id] = await seal(entry, d, { username: f.username.value, password: f.password.value });
    f.password.value = "";
    await call("/vault/entries", { method: "POST", body: { ...entry, label: f.label.value, sealed } });
    toast("Saved");
    renderVault(el, { toast, confirmButton, action });
  }));
}

// ---- in a handoff: "Sign in to …" --------------------------------------------

/** The one panel following each sign-in attempt: a panel mounted again (the page re-rendered) takes over. */
const followers = new Map();

/**
 * Sign-in buttons for one handoff. The saved sign-ins for the site open in the desktop's browser come
 * first; the others are folded away. While nothing runs it follows the desktop, so opening a site's
 * sign-in page there brings up its button. `onDone` runs when a sign-in succeeded and the server
 * ended the handoff. Renders nothing when the vault is empty.
 */
export async function mountSignIn(el, handoffId, { toast, onDone, settingsLink = true }) {
  const path = `/handoffs/${encodeURIComponent(handoffId)}/signin`;
  let data;
  try {
    data = await call(path);
  } catch {
    return;
  }
  if (!data.entries.length) return;
  const me = await localDevice();
  if (!me) {
    el.innerHTML = `<div class="small muted">Sign in from the vault: set up this device${settingsLink ? ` in <a href="#/settings">Settings → Sign-in vault</a>` : " in the Tandesk app (Settings → Sign-in vault)"} first.</div>`;
    return;
  }
  let busy = false;
  let step = "";
  let view = "";
  const viewOf = (d) => JSON.stringify([d.host, d.entries.map((e) => [e.id, e.label, e.match])]);
  const say = (s) => {
    step = s ?? "";
    const out = el.querySelector("#sign-step");
    if (out) out.textContent = step;
  };
  const lock = (on) => el.querySelectorAll("[data-sign]").forEach((b) => (b.disabled = on));

  function render() {
    view = viewOf(data);
    const open = el.querySelector("#sign-more")?.open ?? false;
    const q = el.querySelector("#sign-filter")?.value ?? "";
    const matched = data.entries.filter((e) => e.match);
    const rest = data.entries.filter((e) => !e.match);
    const button = (e, primary) => `<button data-sign="${esc(e.id)}" data-q="${esc(`${e.label} ${e.url ?? ""}`.toLowerCase())}"${primary ? ` class="primary"` : ""}>Sign in to ${esc(e.label)}</button>`;
    el.innerHTML = `<div class="stack">
      ${matched.length
        ? `<div class="row">${matched.map((e, i) => button(e, i === 0)).join("")}</div>`
        : `<div class="small muted">${data.host ? `No saved sign-in for ${esc(data.host)}. ` : ""}Open the site's sign-in page in the desktop and your saved sign-in shows up here.</div>`}
      ${rest.length ? `<details id="sign-more"${open ? " open" : ""}><summary class="small">${matched.length ? "Other" : "All"} saved sign-ins (${rest.length})</summary>
        <div class="stack" style="margin-top:8px">
          ${rest.length > 6 ? `<input id="sign-filter" type="search" placeholder="Filter by name or site" autocomplete="off" spellcheck="false" value="${esc(q)}">` : ""}
          <div class="row" id="sign-rest">${rest.map((e) => button(e, false)).join("")}</div>
        </div>
      </details>` : ""}
      <div class="small muted" id="sign-step"></div>
    </div>`;
    say(step);
    const filter = el.querySelector("#sign-filter");
    const apply = () => {
      const v = filter.value.trim().toLowerCase();
      for (const b of el.querySelectorAll("#sign-rest [data-sign]")) b.hidden = !!v && !b.dataset.q.includes(v);
    };
    filter?.addEventListener("input", apply);
    if (filter) apply();
    el.querySelectorAll("[data-sign]").forEach((b) => b.addEventListener("click", () => signIn(data.entries.find((e) => e.id === b.dataset.sign))));
    lock(busy);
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
        a = await call(`/signins/${encodeURIComponent(id)}`);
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

  render();
  // A sign-in already running for this handoff (the page was reloaded, say) is followed, not started again.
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
      }
    } catch {}
  }, 3000);
}
