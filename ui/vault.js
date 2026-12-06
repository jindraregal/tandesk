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

/**
 * Sign-in buttons for one handoff. `onDone` runs when a sign-in succeeded and the server ended
 * the handoff. Renders nothing when the vault is empty.
 */
export async function mountSignIn(el, handoffId, { toast, onDone, settingsLink = true }) {
  let data;
  try {
    data = await call(`/handoffs/${encodeURIComponent(handoffId)}/signin`);
  } catch {
    return;
  }
  if (!data.entries.length) return;
  const me = await localDevice();
  if (!me) {
    el.innerHTML = `<div class="small muted">Sign in from the vault: set up this device${settingsLink ? ` in <a href="#/settings">Settings → Sign-in vault</a>` : " in the Tandesk app (Settings → Sign-in vault)"} first.</div>`;
    return;
  }
  el.innerHTML = `<div class="row" style="flex-wrap:wrap;gap:8px">${data.entries.map((e, i) => `<button data-sign="${esc(e.id)}" class="${i === 0 && e.match ? "primary" : ""}">Sign in to ${esc(e.label)}</button>`).join("")}</div><div class="small muted" id="sign-step"></div>`;
  const stepEl = el.querySelector("#sign-step");
  el.querySelectorAll("[data-sign]").forEach((b) => b.addEventListener("click", async () => {
    const entry = data.entries.find((e) => e.id === b.dataset.sign);
    el.querySelectorAll("[data-sign]").forEach((x) => (x.disabled = true));
    try {
      stepEl.textContent = "Opening the password on this device…";
      let secret = await openEntry(entry, me);
      const attempt = await call(`/handoffs/${encodeURIComponent(handoffId)}/signin`, { method: "POST", body: { entry: entry.id, username: secret.username, password: secret.password } });
      secret = null;
      for (let a = attempt; ; ) {
        stepEl.textContent = a.step;
        if (a.status !== "running") {
          if (a.status === "signed_in") {
            toast(`Signed in to ${entry.label}`);
            onDone?.();
          }
          break;
        }
        await new Promise((r) => setTimeout(r, 1000));
        a = await call(`/signins/${a.id}`);
      }
    } catch (err) {
      stepEl.textContent = /operation|decrypt/i.test(err.message) ? "This device could not open that password (it was saved for other devices or changed). Save it again in Settings." : err.message;
    } finally {
      el.querySelectorAll("[data-sign]").forEach((x) => (x.disabled = false));
    }
  }));
}
