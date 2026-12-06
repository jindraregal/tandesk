// Live desktop view over noVNC. The server bridges the WebSocket to the
// desktop's VNC port; auth is the session (or handoff) cookie.
import RFB from "/vendor/novnc/core/rfb.js";

// `vmState()` (optional) reports the desktop's power state; while it isn't running the view waits
// with a Start/Wake button (`power(action)`) instead of reconnecting, which the server refuses.
export function mountViewer(container, vm, { viewOnly = true, onState, vmState, power } = {}) {
  container.innerHTML = '<div></div><div class="overlay">Connecting…</div>';
  const screen = container.firstElementChild;
  const overlay = container.lastElementChild;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  let rfb = null;
  let closed = false;
  let retry = 0;
  let waiting = null;

  async function retryLater() {
    const state = await vmState?.().catch(() => null);
    if (closed) return;
    if (!state || state === "running") {
      overlay.textContent = "Reconnecting…";
      setTimeout(connect, Math.min(1000 * 2 ** retry++, 10000));
      return;
    }
    const asleep = state === "paused";
    overlay.innerHTML = `<div class="stack" style="pointer-events:auto;text-align:center"><div>${asleep ? "Asleep" : "Stopped"}</div>${power ? `<button class="primary">${asleep ? "Wake" : "Start"}</button>` : ""}</div>`;
    overlay.querySelector("button")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      overlay.textContent = asleep ? "Waking…" : "Starting…";
      await power(asleep ? "wake" : "start").catch(() => {});
      retry = 0;
      connect();
    });
    // Started elsewhere (Claude, another device): pick it up.
    waiting = setTimeout(() => !closed && retryLater(), 5000);
  }

  function connect() {
    clearTimeout(waiting);
    rfb = new RFB(screen, `${proto}://${location.host}/api/vms/${vm}/vnc`, { wsProtocols: ["binary"] });
    rfb.scaleViewport = true;
    rfb.viewOnly = viewOnly;
    rfb.background = "#000";
    rfb.addEventListener("connect", () => {
      retry = 0;
      overlay.textContent = "";
      onState?.("connected");
    });
    rfb.addEventListener("disconnect", () => {
      onState?.("disconnected");
      if (closed) return;
      retryLater();
    });
  }
  connect();

  return {
    setViewOnly(v) {
      viewOnly = v;
      if (rfb) rfb.viewOnly = v;
      if (!v) rfb?.focus();
    },
    paste(text) {
      rfb?.clipboardPasteFrom(text);
    },
    /** Type a string as key presses (for phones, where the VNC canvas gets no keyboard). */
    type(text) {
      for (const ch of text) {
        const code = ch === "\n" ? 0xff0d : ch.codePointAt(0) < 256 ? ch.codePointAt(0) : 0x01000000 + ch.codePointAt(0);
        rfb?.sendKey(code);
      }
    },
    key(keysym) {
      rfb?.sendKey(keysym);
    },
    /** Fit the whole desktop on screen, or show it 1:1 (scroll or pan around it). */
    setFit(fit) {
      if (!rfb) return;
      rfb.scaleViewport = fit;
      rfb.clipViewport = !fit;
    },
    /** In pan mode a drag moves the view instead of the mouse. */
    setPan(on) {
      if (!rfb) return;
      if (on) rfb.clipViewport = true;
      rfb.dragViewport = on;
    },
    destroy() {
      closed = true;
      clearTimeout(waiting);
      rfb?.disconnect();
    },
  };
}
