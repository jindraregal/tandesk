// Tandesk PWA: desktops, approvals, takeover. No framework; hash routes:
//   #/            desktops + pending approvals/handoffs
//   #/vm/<name>   live view, take over, files, activity
//   #/vault       saved sign-ins, devices that can open them, import
//   #/settings    notifications, how to connect Claude
import { mountViewer } from "/viewer.js";
import { mountControls, toggleFull } from "/controls.js";
import { capturedNote, mountSignIns, renderVault } from "/vault.js";
import { icon } from "/icons.js";

const app = document.getElementById("app");
let state = null;
let teardown = () => {};

// ---- tiny helpers ---------------------------------------------------------

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ago = (ms) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
};
const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} kB` : `${(n / 1048576).toFixed(1)} MB`);

function toast(msg) {
  const t = Object.assign(document.createElement("div"), { className: "toast", textContent: msg });
  document.body.append(t);
  setTimeout(() => t.remove(), 3000);
}

async function api(path, { method = "GET", body, raw } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { "x-tandesk": "1", ...(body && !raw ? { "Content-Type": "application/json" } : {}) },
    body: raw ? body : body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && path !== "/login") {
    renderLogin();
    throw new Error("signed out");
  }
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data?.error ?? res.statusText);
  return data;
}

const action = (fn) => async (e) => {
  const btn = e?.currentTarget;
  if (btn) btn.disabled = true;
  try {
    await fn(e);
  } catch (err) {
    if (err.message !== "signed out") toast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
};

// ---- login ----------------------------------------------------------------

function renderLogin() {
  teardown();
  teardown = () => {};
  app.className = "";
  app.innerHTML = `
    <header class="bar"><h1><img src="/icon.svg" alt="">Tandesk</h1></header>
    <form class="card stack" id="login">
      <label class="small muted" for="pw">Password</label>
      <input id="pw" type="password" autocomplete="current-password" autofocus required>
      <div class="small err" id="login-err" hidden></div>
      <button class="primary" type="submit">Sign in</button>
    </form>`;
  const err = app.querySelector("#login-err");
  app.querySelector("#login").addEventListener("submit", async (e) => {
    e.preventDefault();
    err.hidden = true;
    try {
      const { url } = await api("/login", { method: "POST", body: { password: app.querySelector("#pw").value } });
      // With an https PUBLIC_URL the session cookie is https-only, and a browser on plain http drops it.
      if ((await fetch("/api/state", { headers: { "x-tandesk": "1" } })).status === 401) {
        throw new Error(
          url?.startsWith("https://") && location.protocol !== "https:"
            ? `The password is right, but this browser keeps the sign-in only over https. Open ${url}${/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname) ? "" : ", or http://localhost through an SSH tunnel"}.`
            : "The password is right, but this browser didn't keep the sign-in. Allow cookies for this site.",
        );
      }
      route();
    } catch (x) {
      err.textContent = x.message;
      err.hidden = false;
    }
  });
}

// ---- notifications --------------------------------------------------------

// The service worker keeps the app shell offline and receives push. Registering it fails on an
// untrusted certificate, and navigator.serviceWorker.ready then never settles: run without push.
const swRegistered = "serviceWorker" in navigator ? navigator.serviceWorker.register("/sw.js").catch(() => null) : Promise.resolve(null);
const serviceWorker = async () => ((await swRegistered) ? Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(r, 10_000, null))]) : null);

async function pushStatus() {
  const reg = "PushManager" in window ? await serviceWorker() : null;
  if (!reg) return "unsupported";
  const sub = await reg.pushManager.getSubscription();
  if (sub) return "on";
  return Notification.permission === "denied" ? "denied" : "off";
}

async function enablePush() {
  const reg = await serviceWorker();
  if (!reg) throw new Error("Notifications need Tandesk over https with a trusted certificate.");
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Notifications were not allowed.");
  const key = Uint8Array.from(atob(state.push.publicKey.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api("/push/subscribe", { method: "POST", body: sub.toJSON() });
  toast("Notifications on");
}

async function disablePush() {
  const reg = await serviceWorker();
  const sub = await reg?.pushManager.getSubscription();
  if (sub) {
    await api("/push/unsubscribe", { method: "POST", body: { endpoint: sub.endpoint } });
    await sub.unsubscribe();
  }
  toast("Notifications off");
}

// ---- home -----------------------------------------------------------------

/** A desktop's current display name (it may have been renamed since). */
const vmLabel = (id) => state?.vms?.find((v) => v.name === id)?.title ?? id;

function approvalCard(a) {
  const what =
    a.kind === "delete" ? `wants to <b>delete</b> ${esc(vmLabel(a.vm))}`
    : a.kind === "root" ? `wants <b>root</b> on ${esc(vmLabel(a.vm))} (it could then read logins made there)`
    : `wants access to <b>${esc(vmLabel(a.vm))}</b>`;
  return `
    <div class="card alert">
      <div class="small muted">${esc(a.requester)} · ${ago(a.created_at)}</div>
      <div style="margin:4px 0 10px">${what}${a.kind !== "delete" ? `: ${esc(a.reason)}` : ""}</div>
      <div class="row">
        <button class="primary sm" data-approve="${esc(a.id)}">${a.kind === "delete" ? "Delete" : "Allow"}</button>
        <button class="sm" data-deny="${esc(a.id)}">Deny</button>
      </div>
    </div>`;
}

function handoffCard(h) {
  return `
    <div class="card alert handoff">
      <a class="linkrow" href="#/vm/${esc(h.vm)}?handoff=${esc(h.id)}">
        <span class="grow">
          <span class="small muted">${esc(h.requester)} · ${ago(h.created_at)} · ${esc(vmLabel(h.vm))}</span>
          <div style="margin-top:2px">${esc(h.reason)}</div>
        </span>
        ${icon.chevron}
      </a>
      <button class="sm" data-dismiss="${esc(h.id)}" title="Close it without doing it; Claude stops waiting">Dismiss</button>
    </div>`;
}

async function renderHome() {
  state = await api("/state");
  const push = await pushStatus();
  const { vms, approvals, handoffs, image } = state;
  const sizes = sizeChoices(state);
  app.className = "";
  app.innerHTML = `
    <header class="bar">
      <h1><img src="/icon.svg" alt="">Tandesk</h1>
      <a class="btn icon" href="#/vault" aria-label="Sign-ins" title="Sign-ins">${icon.key}</a>
      <a class="btn icon" href="#/settings" aria-label="Settings" title="Settings">${icon.settings}</a>
      <button id="new" class="primary">${icon.plus}New</button>
    </header>
    ${push === "off" ? `<div class="card row"><div class="grow">Get a notification when Claude needs an approval or your hands.</div><button class="primary sm" id="push-on">Turn on</button></div>` : ""}
    ${image.state === "building" ? `<div class="card small muted">Preparing the desktop image (first boot takes a few minutes)… ${esc(image.detail ?? "")}</div>` : ""}
    ${image.state === "error" ? `<div class="card small" style="color:var(--danger)">Desktop image failed: ${esc(image.detail)}</div>` : ""}
    ${!state.mcp.everUsed ? `<div class="card row"><div class="grow"><b>Connect Claude to get started.</b><div class="small muted">Create a key for Claude Code, claude.ai or Claude Desktop and paste one line.</div></div><a class="btn primary" href="#/connect">Connect Claude</a></div>` : ""}
    ${handoffs.length ? `<h2>Needs you</h2>${handoffs.map(handoffCard).join("")}` : ""}
    ${approvals.length ? `<h2>Approvals</h2>${approvals.map(approvalCard).join("")}` : ""}
    <h2 class="row"><span class="grow">Desktops</span><span class="small muted" style="font-weight:400">${budgetLine(state.budget)}</span></h2>
    ${vms.length ? `<div class="vms">${vms.map(vmCard).join("")}</div>` : `<div class="card empty">No desktops yet. Ask Claude to create one, or press + New.</div>`}
    <dialog id="new-dlg">
      <form class="stack" id="new-form">
        <b>New desktop</b>
        <input name="name" placeholder="name, e.g. research" pattern="[a-z][a-z0-9\\-]{1,30}[a-z0-9]" required>
        <select name="size">${sizes.options}</select>
        ${sizes.note ? `<div class="small muted">${esc(sizes.note)}</div>` : ""}
        <div class="small err" id="new-err" hidden></div>
        <div class="row"><button class="primary" type="submit">Create</button><button type="button" id="new-cancel">Cancel</button></div>
      </form>
    </dialog>`;

  app.querySelector("#push-on")?.addEventListener("click", action(async () => (await enablePush(), renderHome())));
  app.querySelectorAll("[data-approve]").forEach((b) => b.addEventListener("click", action(async () => (await api(`/approvals/${b.dataset.approve}/approve`, { method: "POST" }), renderHome()))));
  app.querySelectorAll("[data-dismiss]").forEach((b) => b.addEventListener("click", action(async () => (await api(`/handoffs/${b.dataset.dismiss}/dismiss`, { method: "POST" }), renderHome()))));
  app.querySelectorAll("[data-deny]").forEach((b) => b.addEventListener("click", action(async () => (await api(`/approvals/${b.dataset.deny}/deny`, { method: "POST" }), renderHome()))));
  const dlg = app.querySelector("#new-dlg");
  const form = app.querySelector("#new-form");
  const err = app.querySelector("#new-err");
  app.querySelector("#new").addEventListener("click", () => ((err.hidden = true), dlg.showModal()));
  app.querySelector("#new-cancel").addEventListener("click", () => dlg.close());
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const create = form.querySelector('button[type="submit"]');
    create.disabled = true;
    create.textContent = "Creating…";
    err.hidden = true;
    try {
      await api("/vms", { method: "POST", body: { name: f.get("name"), size: f.get("size") } });
      dlg.close();
      location.hash = `#/vm/${f.get("name")}`;
    } catch (x) {
      // Stays in the dialog: a refusal (the budget, a taken name) says what to change.
      if (x.message !== "signed out") ((err.textContent = x.message), (err.hidden = false));
    } finally {
      create.disabled = false;
      create.textContent = "Create";
    }
  });

  // Live thumbnails while the page is visible.
  const refreshThumbs = () =>
    app.querySelectorAll("[data-thumb]").forEach((el) => {
      const img = new Image();
      img.onload = () => (el.style.backgroundImage = `url(${img.src})`);
      img.src = `/api/vms/${el.dataset.thumb}/screenshot?t=${Date.now()}`;
    });
  refreshThumbs();
  const timer = setInterval(() => document.visibilityState === "visible" && (refreshThumbs(), softRefresh()), 8000);
  teardown = () => clearInterval(timer);
}

/** Re-render the home view only when something besides thumbnails changed. */
let lastSig = "";
async function softRefresh() {
  const s = await api("/state").catch(() => null);
  // Not under an open New dialog: re-rendering would close it, and the error shown in it.
  if (!s || app.querySelector("#new-dlg")?.open) return;
  const sig = JSON.stringify([s.vms.map((v) => [v.name, v.state, v.controller]), s.approvals.map((a) => a.id), s.handoffs.map((h) => h.id + h.status), s.image.state]);
  if (lastSig && sig !== lastSig && location.hash.replace(/^#/, "") in { "": 1, "/": 1 }) renderHome();
  lastSig = sig;
}

/** Sizes for a new desktop: the server's default preselected, any that can never fit the budget disabled. */
function sizeChoices({ sizes, defaultSize, budget: b }) {
  const fits = (s) => s.cpus <= b.cpus.max && s.memoryMb <= b.memoryMb.max;
  const usable = Object.keys(sizes).filter((k) => fits(sizes[k]));
  const pick = usable.includes(defaultSize) ? defaultSize : usable[0];
  const options = Object.entries(sizes)
    .map(([k, s]) => `<option value="${esc(k)}"${k === pick ? " selected" : ""}${fits(s) ? "" : " disabled"}>${esc(`${k[0].toUpperCase()}${k.slice(1)} · ${s.memoryMb / 1024} GB · ${s.cpus} CPU`)}</option>`)
    .join("");
  const note = usable.length === Object.keys(sizes).length ? "" :
    `${usable.length ? "Larger sizes don't" : "No size does"} fit in what this server lets all desktops use (${b.cpus.max} CPU, ${(b.memoryMb.max / 1024).toFixed(1)} GB); RESOURCE_CPU_PERCENT and RESOURCE_MEMORY_PERCENT raise it.`;
  return { options, note };
}

/** "2/6 CPU · 4.0/19.0 GB · 5 GB disk each" — what running desktops reserve against the cap. */
function budgetLine(b) {
  if (!b) return "";
  const gb = (mb) => (mb / 1024).toFixed(1);
  return `${b.cpus.used}/${b.cpus.max} CPU · ${gb(b.memoryMb.used)}/${gb(b.memoryMb.max)} GB RAM${b.diskGb ? ` · ${b.diskGb} GB disk each` : ""}`;
}

function vmCard(v) {
  return `
    <a class="card vm" href="#/vm/${esc(v.name)}">
      <div class="thumb" ${v.state === "running" ? `data-thumb="${esc(v.name)}"` : ""}></div>
      <div class="meta">
        <div class="row"><span class="dot ${esc(v.state)}"></span><span class="name grow ellipsis">${esc(v.title ?? v.name)}</span>${v.state === "paused" ? `<span class="badge">asleep</span>` : ""}${v.controller === "human" ? `<span class="badge human">you're driving</span>` : ""}</div>
        <div class="small muted ellipsis">${esc(v.created_by)} · ${ago(v.last_active_at)}</div>
      </div>
    </a>`;
}

// ---- one desktop ----------------------------------------------------------

async function renderVm(name, params) {
  state = await api("/state");
  const vm = state.vms.find((v) => v.name === name);
  if (!vm) {
    app.innerHTML = `<header class="bar"><a class="back" href="#/" aria-label="Back">${icon.back}</a><h1>${esc(name)}</h1></header><div class="card empty">This desktop doesn't exist (any more).</div>`;
    return;
  }
  const handoffId = params.get("handoff");
  const handoff = handoffId ? state.handoffs.find((h) => h.id === handoffId) : null;
  if (handoff) await api(`/handoffs/${handoff.id}/activate`, { method: "POST" });

  app.className = "wide";
  app.innerHTML = `
    <header class="bar">
      <a class="back" href="#/" aria-label="Back">${icon.back}</a>
      <h1 class="ellipsis"><span class="dot ${esc(vm.state)}"></span>${esc(vm.title ?? vm.name)}</h1>
    </header>
    ${handoff ? `<div class="card alert stack">
      <div><div class="small muted">${esc(handoff.requester ?? "Claude")} asks for a hand</div><div>${esc(handoff.reason)}</div></div>
      <input id="note" placeholder="Note for Claude (optional)" aria-label="Note for Claude, sent with Done">
    </div>` : ""}
    <div class="stage" id="stage">
      <div class="viewer" id="viewer"></div>
      <div class="stagebar">
        <span class="grow small muted who" id="who"></span>
        <button id="full" class="icon" aria-label="Full screen" title="Full screen">${icon.expand}</button>
        <button id="drive" class="primary"></button>
      </div>
      <div class="dock" id="dock" hidden>
        <section id="controls"></section>
        <section id="signins" class="card vpanel" hidden></section>
      </div>
    </div>
    <div class="tabs seg" role="group" aria-label="Sections"><button data-tab="activity" class="on">Activity</button><button data-tab="files">Files</button><button data-tab="manage">Manage</button></div>
    <section id="tab"></section>`;

  let human = vm.controller === "human" || !!handoff;
  const viewer = mountViewer(app.querySelector("#viewer"), name, {
    viewOnly: !human,
    vmState: async () => (await api("/state")).vms.find((v) => v.name === name)?.state,
    power: (a) => api(`/vms/${name}/${a}`, { method: "POST" }),
  });
  const drive = app.querySelector("#drive");
  const dock = app.querySelector("#dock");
  mountControls(app.querySelector("#controls"), name, { viewer, toast, enabled: () => human });
  const paintDrive = () => {
    drive.textContent = handoff ? "Done" : human ? "Hand back to Claude" : "Take over";
    drive.title = handoff ? "Hand the desktop back to Claude" : "";
    drive.classList.toggle("primary", !!handoff || !human);
    app.querySelector("#who").textContent = human ? "You're driving" : "View only";
    dock.hidden = !human;
  };
  // Whenever the owner drives: the saved sign-ins for the site open in the desktop, and every other one by search.
  const signins = app.querySelector("#signins");
  const paintSignIns = () => {
    signins.hidden = true;
    signins.replaceChildren();
    if (!human) return;
    // A fresh element each time: a panel from an earlier takeover stops once it is detached.
    const el = Object.assign(document.createElement("div"), { className: "stack" });
    el.style.display = "contents";
    signins.append(el);
    mountSignIns(el, handoff ? { handoff: handoff.id } : { vm: name }, { toast, panel: signins, onDone: handoff ? () => (location.hash = `#/vm/${name}`) : undefined });
  };
  paintDrive();
  paintSignIns();
  drive.addEventListener("click", action(async () => {
    if (handoff) {
      const out = await api(`/handoffs/${handoff.id}/done`, { method: "POST", body: { note: app.querySelector("#note").value || null } });
      toast(out?.captured ? `${capturedNote(out.captured)} Handed back to Claude.` : "Handed back to Claude");
      location.hash = `#/vm/${name}`;
      return;
    }
    const out = await api(`/vms/${name}/${human ? "release" : "takeover"}`, { method: "POST" });
    if (out?.captured) toast(capturedNote(out.captured));
    human = !human;
    viewer.setViewOnly(!human);
    paintDrive();
    paintSignIns();
  }));
  app.querySelector("#full").addEventListener("click", () => toggleFull(app.querySelector("#stage")));

  const tabEl = app.querySelector("#tab");
  const tabs = { activity: () => renderActivity(tabEl, name), files: () => renderFiles(tabEl, name, "~/Shared"), manage: () => renderManage(tabEl, vm) };
  app.querySelectorAll("[data-tab]").forEach((b) =>
    b.addEventListener("click", () => {
      app.querySelectorAll("[data-tab]").forEach((x) => x.classList.toggle("on", x === b));
      tabs[b.dataset.tab]();
    }),
  );
  tabs.activity();
  const timer = setInterval(() => document.visibilityState === "visible" && app.querySelector('[data-tab="activity"].on') && renderActivity(tabEl, name), 5000);
  teardown = () => {
    clearInterval(timer);
    viewer.destroy();
  };
}

async function renderActivity(el, name) {
  const events = await api(`/vms/${name}/events`);
  el.innerHTML = events.length
    ? `<ul class="list card">${events.map((e) => `<li><span class="small muted" style="flex:none;width:72px">${ago(e.at)}</span><span class="grow"><b>${esc(e.action)}</b> <span class="muted">${esc(e.detail)}</span><div class="small muted ellipsis">${esc(e.actor)}</div></span></li>`).join("")}</ul>`
    : `<div class="card empty">Nothing yet.</div>`;
}

async function renderFiles(el, name, path) {
  const data = await api(`/vms/${name}/files?path=${encodeURIComponent(path)}`);
  const parent = data.path.replace(/\/[^/]+$/, "") || "/";
  el.innerHTML = `
    <div class="card">
      <div class="row" style="margin-bottom:8px">
        <span class="mono grow ellipsis">${esc(data.path)}</span>
        <label class="btn">Upload<input type="file" id="up" multiple hidden></label>
      </div>
      <ul class="list">
        ${data.path !== "/" ? `<li><a href="#" data-dir="${esc(parent)}">‹ ..</a></li>` : ""}
        ${data.entries.sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name)).map((f) => `<li>
          ${f.dir ? `<a class="grow ellipsis" href="#" data-dir="${esc(data.path + "/" + f.name)}">📁 ${esc(f.name)}</a>` : `<a class="grow ellipsis" href="/api/vms/${esc(name)}/files?download=1&path=${encodeURIComponent(data.path + "/" + f.name)}">${esc(f.name)}</a><span class="small muted">${size(f.size)}</span>`}
        </li>`).join("") || `<li class="muted">Empty. Files here are shared with Claude.</li>`}
      </ul>
    </div>`;
  el.querySelectorAll("[data-dir]").forEach((a) => a.addEventListener("click", (e) => (e.preventDefault(), renderFiles(el, name, a.dataset.dir))));
  el.querySelector("#up").addEventListener("change", action(async (e) => {
    for (const file of e.target.files) {
      toast(`Uploading ${file.name}…`);
      await api(`/vms/${name}/files?path=${encodeURIComponent(data.path + "/" + file.name)}`, { method: "PUT", body: file, raw: true });
    }
    renderFiles(el, name, data.path);
  }));
}

function renderManage(el, vm) {
  el.innerHTML = `
    <div class="card stack">
      <div class="small muted">Created by ${esc(vm.created_by)} · ${esc(vm.size)} · ${vm.state === "paused" ? "asleep" : esc(vm.state)}</div>
      <form class="row" id="rename" style="gap:8px"><input id="rename-to" value="${esc(vm.title ?? vm.name)}" pattern="[a-z][a-z0-9\-]{1,30}[a-z0-9]" required aria-label="Name" style="flex:1;min-width:0"><button>Rename</button></form>
      <div class="row">
        ${vm.state === "paused" ? `<button data-power="wake">Wake</button>` : `<button data-power="sleep" title="Freeze instantly with everything open">Sleep</button>`}
        <button data-power="start">Start</button><button data-power="restart">Restart</button><button data-power="stop" title="Shut down and free memory">Stop</button>
      </div>
      <div class="small muted">Sleep freezes the desktop instantly with everything open (memory stays reserved). Stop frees memory. Claude wakes or starts it on its next action.</div>
      <label class="small muted" for="vm-size">Size</label>
      <select id="vm-size">${Object.entries({ small: "Small · 2 GB, 1 CPU", medium: "Medium · 4 GB, 2 CPU", large: "Large · 8 GB, 4 CPU" }).map(([k, l]) => `<option value="${k}" ${k === vm.size ? "selected" : ""}>${l}</option>`).join("")}</select>
      <label class="small muted" for="look-tz">Time zone, browser language, screen</label>
      <div class="row" style="gap:6px"><input id="look-tz" placeholder="UTC" value="${esc(vm.look?.timezone ?? "")}"><input id="look-lang" placeholder="en-US" value="${esc(vm.look?.language ?? "")}"><input id="look-screen" placeholder="1280x800" value="${esc(vm.look?.screen ?? "")}"><button id="look-save">Save</button></div>
      <div class="small muted">Match where the desktop's IP is, e.g. Europe/Prague, cs-CZ, 1920x1080. Saving restarts the desktop; files and saved logins stay.</div>
      <label class="small muted" for="auto-sleep">Auto-sleep when idle</label>
      <select id="auto-sleep">${[[0, "Never"], [5, "After 5 min"], [15, "After 15 min"], [30, "After 30 min"], [60, "After 1 hour"], [240, "After 4 hours"]].concat([0, 5, 15, 30, 60, 240].includes(vm.autoSleep) ? [] : [[vm.autoSleep, `After ${vm.autoSleep} min`]]).map(([m, l]) => `<option value="${m}" ${m === vm.autoSleep ? "selected" : ""}>${l}</option>`).join("")}</select>
      <div class="small muted">Idle = no Claude action, no open viewer, no file transfer and no real network or CPU work (downloads and renders keep it awake).</div>
      <label class="row" for="mouse-smooth" style="gap:8px"><input type="checkbox" id="mouse-smooth" style="width:auto;min-height:0" ${vm.cursor?.smooth ? "checked" : ""}>
        <span><b>Smooth mouse</b><div class="small muted">Claude's pointer glides to what it clicks (ghost-cursor) instead of jumping, so hover menus react and you can follow it.</div></span></label>
      <details id="mouse-more"><summary class="small muted">Mouse options (ghost-cursor, its defaults)</summary>
        <div class="stack" style="gap:6px;margin-top:6px">
          ${[["moveSpeed", "Move speed (empty = random)"], ["overshootThreshold", "Overshoot past px"], ["paddingPercentage", "Click spot: 0 = anywhere, 100 = center"], ["hesitate", "Wait before click, ms"], ["waitForClick", "Press length, ms"], ["moveDelay", "Pause after click, ms"], ["scrollSpeed", "Scroll speed 1–100"], ["scrollDelay", "Pause after scroll, ms"], ["maxTries", "Tries on a moving target"]].map(([k, l]) => `<label class="row small" style="gap:8px"><span class="grow">${l}</span><input data-mouse="${k}" type="number" step="any" style="width:7em" value="${esc(vm.cursor?.[k] ?? "")}"></label>`).join("")}
          <label class="row small" style="gap:8px"><input type="checkbox" id="mouse-rand" style="width:auto;min-height:0" ${vm.cursor?.randomizeMoveDelay ? "checked" : ""}><span>Random pause after click (0 to the value above)</span></label>
          <div class="row" style="gap:6px"><button id="mouse-save">Save</button><button id="mouse-reset">Defaults</button></div>
        </div>
      </details>
      <label class="row" for="root-on" style="gap:8px"><input type="checkbox" id="root-on" style="width:auto;min-height:0" ${vm.root ? "checked" : ""}>
        <span><b>Root for Claude</b><div class="small muted">Off: Claude's shell can't read the browser's logins and installs software only via apt. On: full root, including your logins on this desktop.</div></span></label>
      <label class="small muted" for="proxy">Egress proxy</label>
      <select id="proxy"><option value="">Direct (no proxy)</option>${state.proxies.map((p) => `<option ${p === vm.proxy ? "selected" : ""}>${esc(p)}</option>`).join("")}</select>
      ${vm.proxy ? `<label class="row" for="proxy-strict" style="gap:8px"><input type="checkbox" id="proxy-strict" style="width:auto;min-height:0" ${vm.proxy_strict ? "checked" : ""}>
        <span><b>Only through the proxy</b><div class="small muted">Offline while the proxy is down, never the route's fallback. Checked after every start and wake: leaving from the server's own IP cuts the desktop off and notifies you.</div></span></label>
      ${vm.egress ? `<div class="small muted">Public IP ${esc(vm.egress.public_ip || "unknown")} · ${esc({ ok: "through the proxy", down: "proxy not answering", direct: "direct (fallback)", blocked: "blocked: went around the proxy" }[vm.egress.status] ?? vm.egress.status)}</div>` : ""}` : ""}
      <hr style="border:0;border-top:1px solid var(--line)">
      <div><b>Access keys</b><div class="small muted">Each Claude session that may use this desktop holds one. Revoke to cut a session off.</div></div>
      <ul class="list" id="vm-keys"><li class="muted small">Loading…</li></ul>
      <hr style="border:0;border-top:1px solid var(--line)">
      <button class="danger" id="del">Delete desktop and its files</button>
    </div>`;
  renderVmKeys(el.querySelector("#vm-keys"), vm.name);
  el.querySelectorAll("[data-power]").forEach((b) => b.addEventListener("click", action(async () => {
    await api(`/vms/${vm.name}/${b.dataset.power}`, { method: "POST" });
    toast({ sleep: "Asleep", wake: "Awake", stop: "Stopped", start: "Started", restart: "Restarted" }[b.dataset.power]);
    route();
  })));
  el.querySelector("#rename").addEventListener("submit", action(async (e) => {
    e.preventDefault();
    await api(`/vms/${vm.name}/rename`, { method: "POST", body: { name: el.querySelector("#rename-to").value.trim() } });
    toast("Renamed");
    route();
  }));
  el.querySelector("#mouse-smooth").addEventListener("change", action(async (e) => (await api(`/vms/${vm.name}/mouse`, { method: "POST", body: { smooth: e.target.checked } }), toast(e.target.checked ? "Smooth mouse on" : "Smooth mouse off"))));
  el.querySelector("#mouse-save").addEventListener("click", action(async () => {
    const body = { randomizeMoveDelay: el.querySelector("#mouse-rand").checked };
    el.querySelectorAll("[data-mouse]").forEach((i) => (body[i.dataset.mouse] = i.value.trim() === "" ? (i.dataset.mouse === "moveSpeed" ? null : undefined) : Number(i.value)));
    await api(`/vms/${vm.name}/mouse`, { method: "POST", body });
    toast("Mouse options saved");
    route();
  }));
  el.querySelector("#mouse-reset").addEventListener("click", action(async () => (await api(`/vms/${vm.name}/mouse`, { method: "POST", body: { reset: true } }), toast("Mouse back to defaults"), route())));
  el.querySelector("#root-on").addEventListener("change", action(async (e) => (await api(`/vms/${vm.name}/root`, { method: "POST", body: { on: e.target.checked } }), toast(e.target.checked ? "Root on" : "Root off"))));
  el.querySelector("#look-save").addEventListener("click", action(async () => {
    const v = (id) => el.querySelector(id).value.trim();
    await api(`/vms/${vm.name}/look`, { method: "POST", body: { timezone: v("#look-tz"), language: v("#look-lang"), screen: v("#look-screen") } });
    toast("Saved; the desktop restarted");
    route();
  }));
  el.querySelector("#vm-size").addEventListener("change", action(async (e) => {
    const r = await api(`/vms/${vm.name}/size`, { method: "POST", body: { size: e.target.value } });
    toast(r.restart_needed ? "Resized; restart the desktop to give it the new memory" : "Resized");
    route();
  }));
  el.querySelector("#auto-sleep").addEventListener("change", action(async (e) => (await api(`/vms/${vm.name}/auto-sleep`, { method: "POST", body: { minutes: Number(e.target.value) } }), toast(Number(e.target.value) ? "Auto-sleep on" : "Auto-sleep off"))));
  el.querySelector("#proxy").addEventListener("change", action(async (e) => (await api(`/vms/${vm.name}/proxy`, { method: "POST", body: { proxy: e.target.value } }), toast("Proxy switched"), route())));
  el.querySelector("#proxy-strict")?.addEventListener("change", action(async (e) => (await api(`/vms/${vm.name}/proxy`, { method: "POST", body: { proxy: vm.proxy, strict: e.target.checked } }), toast(e.target.checked ? "Only through the proxy" : "Fallback allowed"), route())));
  el.querySelector("#del").addEventListener("click", action(async () => {
    const shown = vm.title ?? vm.name;
    if (prompt(`Type "${shown}" to delete it and all its files for good`) !== shown) return;
    await api(`/vms/${vm.name}/delete`, { method: "POST" });
    location.hash = "#/";
  }));
}

// ---- settings -------------------------------------------------------------

async function renderSettings() {
  state = await api("/state");
  const push = await pushStatus();
  app.className = "";
  app.innerHTML = `
    <header class="bar"><a class="back" href="#/" aria-label="Back">${icon.back}</a><h1>Settings</h1></header>
    <h2>Notifications</h2>
    <div class="card row">
      <div class="grow">${{ on: "On for this device.", off: "Off for this device.", denied: "Blocked in browser settings.", unsupported: "Not supported here. On iPhone, add Tandesk to the Home Screen first." }[push]}
        <div class="small muted">${state.push.subscribers} device(s) subscribed</div></div>
      ${push === "on" ? `<button id="test">Test</button><button id="off">Turn off</button>` : push === "off" ? `<button class="primary" id="on">Turn on</button>` : ""}
    </div>
    <h2>Connect Claude</h2>
    <div class="card row">
      <div class="grow">Add Tandesk to Claude Code, claude.ai or Claude Desktop. Creates a key for that app and shows the exact setup.</div>
      <a class="btn primary" href="#/connect">Connect Claude</a>
    </div>
    <h2>Sign-ins</h2>
    <a class="card linkrow" href="#/vault">${icon.key}<span class="grow">Saved sign-ins<div class="small muted">Passwords Tandesk can type for you, and the devices that can open them</div></span>${icon.chevron}</a>
    <h2>Egress routes</h2>
    <section id="egress"><div class="card muted small">Loading…</div></section>
    <h2>API keys</h2>
    <section id="keys"><div class="card muted small">Loading…</div></section>
    <h2>Account</h2>
    <div class="card"><button id="logout">Sign out</button></div>`;
  renderKeys(app.querySelector("#keys"));
  renderEgress(app.querySelector("#egress"));
  app.querySelector("#on")?.addEventListener("click", action(async () => (await enablePush(), renderSettings())));
  app.querySelector("#off")?.addEventListener("click", action(async () => (await disablePush(), renderSettings())));
  app.querySelector("#test")?.addEventListener("click", action(async () => (await api("/push/test", { method: "POST" }), toast("Sent"))));
  app.querySelector("#logout").addEventListener("click", action(async () => (await api("/logout", { method: "POST" }), renderLogin())));
}

// ---- sign-ins ---------------------------------------------------------------

async function renderSignins() {
  app.className = "";
  app.innerHTML = `
    <header class="bar"><a class="back" href="#/" aria-label="Back">${icon.back}</a><h1>Sign-ins</h1></header>
    <section id="vault"><div class="card muted small">Loading…</div></section>`;
  await renderVault(app.querySelector("#vault"), { toast, confirmButton, action });
}

// ---- egress routes ----------------------------------------------------------

/** Upstream proxies desktops can send their traffic through; pick one per desktop under Manage. */
async function renderEgress(el) {
  const routes = await api("/egress");
  el.innerHTML = `
    <div class="card stack">
      <div class="small muted">Each desktop picks one route under Manage, and can switch any time. With fallback on, a desktop goes direct while its proxy is down instead of losing the internet.</div>
      ${routes.map((r) => `
        <div class="stack" style="border-top:1px solid var(--line);padding-top:8px">
          <div class="row"><b class="grow">${esc(r.name)}</b>${r.source === "env" ? `<span class="badge">from env</span>` : ""}</div>
          <div class="mono small muted ellipsis">${esc(r.url)}</div>
          <div class="small muted">${r.used_by.length ? `Used by ${esc(r.used_by.join(", "))}` : "Not used"}</div>
          <div class="row">
            <label class="grow small"><input type="checkbox" data-fallback="${esc(r.name)}" ${r.fallback ? "checked" : ""}> Fall back to direct when it's down</label>
            ${r.source === "env" ? "" : `<button data-url="${esc(r.name)}">Change URL</button><button data-del="${esc(r.name)}">Delete</button>`}
          </div>
        </div>`).join("") || `<div class="muted small">No routes yet.</div>`}
      <form class="stack" id="add-route" style="border-top:1px solid var(--line);padding-top:8px">
        <input name="name" placeholder="Name, e.g. home" autocomplete="off" required>
        <input name="url" placeholder="socks5://user:pass@host:1080 or http://host:3128" autocomplete="off" spellcheck="false" required>
        <label class="small"><input type="checkbox" name="fallback"> Fall back to direct when it's down</label>
        <button class="primary">Add route</button>
      </form>
    </div>`;
  el.querySelectorAll("[data-fallback]").forEach((c) =>
    c.addEventListener("change", action(async () => {
      await api("/egress", { method: "POST", body: { name: c.dataset.fallback, fallback: c.checked } });
      toast(c.checked ? "Fallback on" : "Fallback off");
    })),
  );
  el.querySelectorAll("[data-url]").forEach((b) =>
    b.addEventListener("click", action(async () => {
      const url = prompt(`New URL for ${b.dataset.url}`);
      if (!url) return;
      const fallback = routes.find((r) => r.name === b.dataset.url)?.fallback;
      await api("/egress", { method: "POST", body: { name: b.dataset.url, url, fallback } });
      toast("Route updated");
      renderEgress(el);
    })),
  );
  el.querySelectorAll("[data-del]").forEach((b) =>
    confirmButton(b, "Press again to delete", async () => {
      await api(`/egress/${b.dataset.del}`, { method: "DELETE" });
      toast("Route deleted");
      renderEgress(el);
    }),
  );
  el.querySelector("#add-route").addEventListener("submit", action(async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    await api("/egress", { method: "POST", body: { name: f.get("name"), url: f.get("url"), fallback: f.get("fallback") === "on" } });
    toast("Route added");
    renderEgress(el);
  }));
}

// ---- API keys -------------------------------------------------------------

/** A button that needs a second press to act, since dialogs are easy to tap through. */
function confirmButton(btn, label, fn) {
  let armed = false;
  btn.addEventListener("click", action(async () => {
    if (!armed) {
      armed = true;
      btn.textContent = label;
      btn.classList.add("danger");
      setTimeout(() => ((armed = false), (btn.textContent = btn.dataset.label)), 4000);
      return;
    }
    await fn();
  }));
  btn.dataset.label = btn.textContent;
}

const shortUa = (ua) => {
  if (!ua) return "";
  const m = ua.match(/(claude-code|Claude|node|undici|python-httpx|curl|Mozilla)[^ ]*/i);
  return m ? m[0] : ua.slice(0, 40);
};

async function renderKeys(el) {
  const keys = await api("/tokens");
  el.innerHTML = `
    <div class="card stack">
      <div class="row"><div class="grow small muted">Keys let Claude apps use Tandesk. Each shows when and from where it was last used. Revoking one stops it immediately.</div>
        <a class="btn" href="#/connect">+ New key</a></div>
      ${keys.length ? keys.map((k) => `
        <details class="key ${k.revoked_at ? "revoked" : ""}">
          <summary class="row">
            <span class="dot ${k.revoked_at ? "missing" : k.last_used_at && Date.now() - k.last_used_at < 3600_000 ? "running" : "stopped"}"></span>
            <span class="grow ellipsis"><b>${esc(k.name)}</b> <span class="mono muted">${esc(k.prefix)}</span>${k.source === "env" ? ` <span class="badge">from env</span>` : ""}${k.revoked_at ? ` <span class="badge">revoked</span>` : ""}</span>
            <span class="small muted">${k.last_used_at ? `used ${ago(k.last_used_at)}` : "never used"}</span>
          </summary>
          <div class="stack small" style="padding:8px 0 4px 19px">
            <div class="muted">Created ${ago(k.created_at)} · ${k.use_count} request${k.use_count === 1 ? "" : "s"}${k.revoked_at ? ` · revoked ${ago(k.revoked_at)}` : ""}</div>
            ${k.seen.length ? `<table class="seen"><thead><tr><th>Last seen</th><th>IP</th><th>Client</th><th>Requests</th></tr></thead><tbody>
              ${k.seen.map((s) => `<tr><td>${ago(s.last_seen)}</td><td class="mono">${esc(s.ip)}${s.country ? ` <span class="muted">${esc(s.country)}</span>` : ""}</td><td title="${esc(s.user_agent)}">${esc(s.client)}<div class="muted">${esc(shortUa(s.user_agent))}</div></td><td>${s.requests}</td></tr>`).join("")}
            </tbody></table>` : `<div class="muted">No machine has used this key yet.</div>`}
            ${k.revoked_at ? "" : `<div class="row"><button data-rename="${esc(k.id)}">Rename</button><button data-revoke="${esc(k.id)}">Revoke</button></div>`}
          </div>
        </details>`).join("") : `<div class="muted">No keys yet.</div>`}
    </div>`;
  el.querySelectorAll("[data-revoke]").forEach((b) =>
    confirmButton(b, "Press again to revoke", async () => {
      await api(`/tokens/${b.dataset.revoke}/revoke`, { method: "POST" });
      toast("Key revoked");
      renderKeys(el);
    }),
  );
  el.querySelectorAll("[data-rename]").forEach((b) =>
    b.addEventListener("click", action(async () => {
      const name = prompt("New name for this key");
      if (!name) return;
      await api(`/tokens/${b.dataset.rename}/rename`, { method: "POST", body: { name } });
      renderKeys(el);
    })),
  );
}

async function renderVmKeys(el, vm) {
  const keys = await api(`/vms/${vm}/keys`);
  el.innerHTML = keys.map((k) => `<li>
      <span class="grow"><span class="${k.revoked_at ? "muted" : ""}">${esc(k.holder)}</span>
        <div class="small muted">created ${ago(k.created_at)} · ${k.revoked_at ? `revoked ${ago(k.revoked_at)}` : k.last_used_at ? `used ${ago(k.last_used_at)}` : "not used yet"}</div></span>
      ${k.revoked_at ? "" : `<button data-vmkey="${esc(k.id)}">Revoke</button>`}
    </li>`).join("") || `<li class="muted small">No keys.</li>`;
  el.querySelectorAll("[data-vmkey]").forEach((b) =>
    confirmButton(b, "Press again", async () => {
      await api(`/vms/${vm}/keys/${b.dataset.vmkey}/revoke`, { method: "POST" });
      renderVmKeys(el, vm);
    }),
  );
}

// ---- onboarding: connect a Claude app -------------------------------------

const CLIENTS = {
  code: { label: "Claude Code", hint: "Terminal. One command.", name: "Claude Code" },
  plugin: { label: "Claude Code plugin", hint: "MCP + a skill that teaches the workflow.", name: "Claude Code plugin" },
  web: { label: "claude.ai / Claude Desktop", hint: "Custom connector in Settings.", name: "claude.ai" },
  other: { label: "Other MCP client", hint: "URL + bearer header.", name: "MCP client" },
};

function setupSteps(kind, base, token) {
  const mcp = `${base}/mcp`;
  const code = (text) => `<div class="snippet"><pre class="conn mono">${esc(text)}</pre><button class="copy" data-copy="${esc(text)}">Copy</button></div>`;
  switch (kind) {
    case "code":
      return `<p>Run this in a terminal. It adds Tandesk to every Claude Code project (<span class="mono">--scope user</span>).</p>
        ${code(`claude mcp add --transport http --scope user tandesk ${mcp} --header "Authorization: Bearer ${token}"`)}
        <p class="small muted">Then start <span class="mono">claude</span> and run <span class="mono">/mcp</span>: "tandesk" should show as connected.</p>`;
    case "plugin":
      return `<p>1. Put the URL and key in your shell profile (e.g. <span class="mono">~/.zshrc</span>):</p>
        ${code(`export TANDESK_URL=${base}
export TANDESK_TOKEN=${token}`)}
        <p>2. Open a new terminal and install the plugin:</p>
        ${code(`claude plugin marketplace add jindraregal/tandesk
claude plugin install tandesk@tandesk`)}
        <p class="small muted">The plugin adds the MCP server and the Tandesk skill.</p>`;
    case "web":
      return `<p>In claude.ai (or Claude Desktop): <b>Settings → Connectors → Add custom connector</b>. Name it <b>Tandesk</b> and paste this URL:</p>
        ${code(`${mcp}/${token}`)}
        <p class="small muted">The key is part of the URL because custom connectors can't send a header. Anyone with this URL can use Tandesk. Revoke the key here if it leaks. Connectors you add on claude.ai also appear in Claude Desktop and the mobile apps.</p>`;
    default:
      return `<p>Streamable HTTP MCP endpoint:</p>${code(mcp)}<p>Header:</p>${code(`Authorization: Bearer ${token}`)}
        <p class="small muted">If the client can't send headers, use <span class="mono">${esc(mcp)}/&lt;key&gt;</span>.</p>`;
  }
}

async function renderConnect() {
  state = await api("/state");
  const base = state.mcp.url.replace(/\/mcp$/, "");
  app.className = "";
  app.innerHTML = `
    <header class="bar"><a class="back" href="#/settings" aria-label="Back">${icon.back}</a><h1>Connect Claude</h1></header>
    <h2>1 · Which app?</h2>
    <div class="choices">${Object.entries(CLIENTS).map(([k, c], i) => `
      <label class="card choice"><input type="radio" name="kind" value="${k}" ${i === 0 ? "checked" : ""}><span><b>${c.label}</b><span class="small muted">${c.hint}</span></span></label>`).join("")}
    </div>
    <div class="card alert small" id="https-note" hidden>claude.ai and Claude Desktop reach Tandesk only at a public <b>https://</b> address, and <span class="mono">PUBLIC_URL</span> is <span class="mono">${esc(base)}</span>. Set it first (a tunnel or a domain, see the README), apply it with <span class="mono">docker compose up -d</span>, then come back.</div>
    <h2>2 · Name the key</h2>
    <form class="card stack" id="mk">
      <input id="key-name" required maxlength="60" placeholder="e.g. Claude Code · MacBook">
      <div class="small muted">Name it after the app and machine, so you know what to revoke later.</div>
      <button class="primary" type="submit">Create key and show setup</button>
    </form>
    <section id="setup"></section>`;
  const nameEl = app.querySelector("#key-name");
  const kind = () => app.querySelector('input[name="kind"]:checked').value;
  const device = /iPhone|iPad/.test(navigator.userAgent) ? "iPhone" : /Android/.test(navigator.userAgent) ? "Android" : /Mac/.test(navigator.userAgent) ? "Mac" : "PC";
  const httpsNote = app.querySelector("#https-note");
  const suggest = () => {
    nameEl.value = `${CLIENTS[kind()].name} · ${device}`;
    httpsNote.hidden = kind() !== "web" || base.startsWith("https://");
  };
  suggest();
  app.querySelectorAll('input[name="kind"]').forEach((r) => r.addEventListener("change", suggest));

  app.querySelector("#mk").addEventListener("submit", action(async (e) => {
    e.preventDefault();
    const k = kind();
    const created = await api("/tokens", { method: "POST", body: { name: nameEl.value } });
    app.querySelector("#mk").querySelector("button").disabled = true;
    const setup = app.querySelector("#setup");
    setup.innerHTML = `
      <h2>3 · Set it up</h2>
      <div class="card stack">
        <div class="small" style="color:var(--warn)">This key is shown only now. Copy it into the app; Tandesk keeps only a fingerprint.</div>
        ${setupSteps(k, base, created.token)}
        <div class="row small" id="wait"><span class="dot"></span><span class="grow">Waiting for the first connection with <b>${esc(created.name)}</b>…</span></div>
      </div>`;
    setup.querySelectorAll("[data-copy]").forEach((b) =>
      b.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(b.dataset.copy);
          b.textContent = "Copied";
          setTimeout(() => (b.textContent = "Copy"), 1500);
        } catch {
          const pre = b.previousElementSibling;
          getSelection().selectAllChildren(pre);
          toast("Select and copy the text manually");
        }
      }),
    );
    setup.scrollIntoView({ behavior: "smooth", block: "start" });
    // Confirm the setup worked by watching for the key's first use.
    const timer = setInterval(async () => {
      const keys = await api("/tokens").catch(() => []);
      const me = keys.find((x) => x.id === created.id);
      if (!me?.last_used_at) return;
      clearInterval(timer);
      const s = me.seen[0];
      setup.querySelector("#wait").innerHTML = `<span class="dot running"></span><span class="grow"><b>Connected.</b> ${esc(s?.client ?? "")} from ${esc(s?.ip ?? "")}${s?.country ? ` (${esc(s.country)})` : ""}. Ask Claude: <i>"Create a Tandesk desktop called research and open example.com"</i>.</span>`;
    }, 3000);
    teardown = () => clearInterval(timer);
  }));
}

// ---- router ---------------------------------------------------------------

async function route() {
  teardown();
  teardown = () => {};
  const [path, query] = location.hash.replace(/^#/, "").split("?");
  const params = new URLSearchParams(query ?? "");
  try {
    let m;
    if ((m = path.match(/^\/vm\/([a-z0-9-]+)$/))) await renderVm(m[1], params);
    else if (path === "/settings") await renderSettings();
    else if (path === "/vault") await renderSignins();
    else if (path === "/connect") await renderConnect();
    else await renderHome();
  } catch (err) {
    if (err.message !== "signed out") toast(err.message);
  }
}

window.addEventListener("hashchange", route);
route();
