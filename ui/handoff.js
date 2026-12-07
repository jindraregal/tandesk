// The page behind a handoff link: one desktop's live view with input, and a Done button.
import { mountViewer } from "/viewer.js";
import { mountControls, toggleFull } from "/controls.js";
import { mountFill, mountSignIn } from "/vault.js";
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
} else {
  const h = await res.json();
  ask.innerHTML = `
    <div class="small muted">${esc(h.requester)} · desktop <b>${esc(h.vm)}</b></div>
    <div>${esc(h.reason)}</div>
    <div id="signin" class="stack"></div>
    <input id="note" placeholder="Optional note for Claude">
    <button class="primary" id="done">Done — hand back to Claude</button>`;
  const viewer = mountViewer(document.getElementById("viewer"), h.vm, { viewOnly: false });
  const over = () => {
    viewer.destroy();
    ask.innerHTML = "<b>Thanks!</b> Claude has the desktop again. You can close this tab.";
    document.getElementById("stage")?.remove();
  };
  document.getElementById("done").onclick = async (e) => {
    e.target.disabled = true;
    await fetch(`/api/handoffs/${encodeURIComponent(id)}/done`, {
      method: "POST",
      headers: { "x-tandesk": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ note: document.getElementById("note").value || null }),
    });
    over();
  };
  mountSignIn(document.getElementById("signin"), { handoff: id }, { toast, onDone: over, settingsLink: false });
  const fill = Object.assign(document.createElement("section"), { id: "fill", className: "controls fill", hidden: true });
  document.getElementById("controls").before(fill);
  mountFill(fill, { handoff: id }, { toast });
  mountControls(document.getElementById("controls"), h.vm, { viewer, toast });
  document.getElementById("full").onclick = () => toggleFull(document.getElementById("stage"));
}
