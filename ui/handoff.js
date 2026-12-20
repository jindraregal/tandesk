// The page behind a handoff link: one desktop's live view with input, its sign-ins, and a Done button.
import { mountViewer } from "/viewer.js";
import { mountControls, toggleFull } from "/controls.js";
import { capturedNote, mountSignIns } from "/vault.js";
const toast = (msg) => {
  const t = Object.assign(document.createElement("div"), { className: "toast", textContent: msg });
  document.body.append(t);
  setTimeout(() => t.remove(), 3000);
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const id = new URLSearchParams(location.search).get("id");
const ask = document.getElementById("ask");
const res = await fetch(`/api/handoffs/${encodeURIComponent(id)}`);
if (!res.ok) {
  ask.innerHTML = "This handoff is over or the link has expired.";
  document.getElementById("stage")?.remove();
} else {
  const h = await res.json();
  ask.innerHTML = `
    <div><div class="small muted">${esc(h.requester)} · desktop <b>${esc(h.vm)}</b></div><div>${esc(h.reason)}</div></div>
    <input id="note" placeholder="Note for Claude (optional)" aria-label="Note for Claude, sent with Done">`;
  const viewer = mountViewer(document.getElementById("viewer"), h.vm, { viewOnly: false });
  const over = () => {
    viewer.destroy();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    ask.innerHTML = "<b>Thanks!</b> Claude has the desktop again. You can close this tab.";
    document.getElementById("stage")?.remove();
  };
  const done = document.getElementById("done");
  done.hidden = false;
  done.onclick = async () => {
    done.disabled = true;
    const res = await fetch(`/api/handoffs/${encodeURIComponent(id)}/done`, {
      method: "POST",
      headers: { "x-tandesk": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ note: document.getElementById("note")?.value || null }),
    });
    // A sign-in being captured was saved on the way.
    const captured = res.ok ? (await res.json().catch(() => ({}))).captured : null;
    if (captured) toast(capturedNote(captured));
    over();
  };
  const signins = document.getElementById("signins");
  const el = document.createElement("div");
  el.style.display = "contents";
  signins.append(el);
  mountSignIns(el, { handoff: id }, { toast, onDone: over, panel: signins, manage: false });
  mountControls(document.getElementById("controls"), h.vm, { viewer, toast });
  document.getElementById("full").onclick = () => toggleFull(document.getElementById("stage"));
}
