// Touch controls for driving a desktop from a phone: everything that's one mouse move or
// shortcut away on a computer but awkward through a remote screen. Keys, scrolling, clicks
// and clipboard go through the server (xdotool on the desktop), so they behave exactly like
// a real keyboard and mouse at the spot you last tapped.

const GROUPS = [
  {
    label: "Edit",
    keys: [
      ["Copy", { copy: true }],
      ["Paste", { paste: true }],
      ["Cut", "ctrl+x"],
      ["Select all", "ctrl+a"],
      ["Undo", "ctrl+z"],
      ["Redo", "ctrl+shift+z"],
      ["⌫", "BackSpace"],
      ["Del", "Delete"],
    ],
  },
  {
    label: "Move",
    keys: [
      ["Scroll ↑", { scroll: "up" }],
      ["Scroll ↓", { scroll: "down" }],
      ["Page ↑", "Prior"],
      ["Page ↓", "Next"],
      ["Top", "ctrl+Home"],
      ["End", "ctrl+End"],
      ["←", "Left"],
      ["↑", "Up"],
      ["↓", "Down"],
      ["→", "Right"],
      ["Tab", "Tab"],
      ["⇧Tab", "shift+Tab"],
      ["Esc", "Escape"],
      ["Enter", "Return"],
    ],
  },
  {
    label: "Mouse",
    keys: [
      ["Right-click", { click: "right" }],
      ["Double-click", { click: "double" }],
      ["Middle", { click: "middle" }],
      ["Scroll ←", { scroll: "left" }],
      ["Scroll →", { scroll: "right" }],
    ],
  },
  {
    label: "Browser",
    keys: [
      ["Address bar", "ctrl+l"],
      ["Back", "alt+Left"],
      ["Forward", "alt+Right"],
      ["Reload", "F5"],
      ["New tab", "ctrl+t"],
      ["Close tab", "ctrl+w"],
      ["Next tab", "ctrl+Tab"],
      ["Find", "ctrl+f"],
      ["Zoom +", "ctrl+plus"],
      ["Zoom −", "ctrl+minus"],
      ["Zoom 0", "ctrl+0"],
    ],
  },
];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * Mount the control panel into `el`. `viewer` is the object from mountViewer (for zoom/pan).
 * `toast(msg)` shows feedback; `enabled()` says whether the human currently drives.
 */
export function mountControls(el, vm, { viewer, toast = () => {}, enabled = () => true }) {
  el.classList.add("controls");
  el.innerHTML = `
    <form class="typebar" autocomplete="off">
      <input name="text" placeholder="Type here, sent to the desktop" enterkeyhint="send" autocapitalize="off" autocorrect="off" spellcheck="false">
      <button type="submit" title="Type the text">Send</button>
      <button type="button" data-send-enter title="Type the text and press Enter">Send ⏎</button>
    </form>
    <div class="row ctl-view">
      <span class="small muted">View</span>
      <button type="button" data-view="fit" class="on">Fit</button>
      <button type="button" data-view="zoom">Zoom 1:1</button>
      <button type="button" data-view="pan">Pan mode</button>
      <input class="combo" placeholder="Other keys, e.g. ctrl+shift+t" aria-label="Key combination">
      <button type="button" data-combo>Press</button>
    </div>
    ${GROUPS.map(
      (g) => `
      <div class="ctl-group">
        <span class="small muted">${g.label}</span>
        <div class="ctl-keys">${g.keys.map(([label, k], i) => `<button type="button" data-g="${g.label}" data-i="${i}">${esc(label)}</button>`).join("")}</div>
      </div>`,
    ).join("")}
    <p class="small muted ctl-help">Tap the screen to click. Two-finger tap right-clicks, and two-finger drag scrolls. The buttons act where you last tapped.</p>`;

  async function input(body) {
    if (!enabled()) {
      toast("Take over first");
      throw new Error("not driving");
    }
    const res = await fetch(`/api/vms/${vm}/input`, {
      method: "POST",
      headers: { "x-tandesk": "1", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast(data.error ?? "Didn't work");
      throw new Error(data.error);
    }
    return data;
  }

  /** Copy the desktop's selection to the phone: Ctrl+C there, then read its clipboard. */
  async function copyToPhone() {
    await input({ action: "key", keys: "ctrl+c" });
    const read = () => new Promise((r) => setTimeout(r, 250)).then(() => input({ action: "clipboard_get" })).then((d) => d.text ?? "");
    try {
      // Safari needs the clipboard write to start inside the tap; ClipboardItem accepts a promise.
      if (window.ClipboardItem && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": read().then((t) => new Blob([t], { type: "text/plain" })) })]);
      } else {
        await navigator.clipboard.writeText(await read());
      }
      toast("Copied to this device");
    } catch {
      const text = await read();
      const field = el.querySelector(".typebar input");
      field.value = text;
      field.select();
      toast("Copied into the text box. Copy it from there");
    }
  }

  /** Paste the phone's clipboard into the desktop: reading needs permission, else use the text box. */
  async function pasteFromPhone() {
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch {
      text = el.querySelector(".typebar input").value;
      if (!text) return toast("Paste into the text box first, then press Paste");
    }
    await input({ action: "clipboard_set", text, paste: true });
  }

  const run = (spec) =>
    typeof spec === "string" ? input({ action: "key", keys: spec })
    : spec.copy ? copyToPhone()
    : spec.paste ? pasteFromPhone()
    : spec.scroll ? input({ action: "scroll", direction: spec.scroll, amount: 5 })
    : input({ action: "click", button: spec.click });

  el.addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b || !el.contains(b)) return;
    try {
      if (b.dataset.g) {
        const g = GROUPS.find((x) => x.label === b.dataset.g);
        b.classList.add("busy");
        await run(g.keys[Number(b.dataset.i)][1]);
      } else if (b.dataset.view) {
        const mode = b.dataset.view;
        if (mode === "pan") {
          const on = !b.classList.contains("on");
          b.classList.toggle("on", on);
          viewer.setPan(on);
          toast(on ? "Pan mode: drag moves the view" : "Pan mode off");
        } else {
          el.querySelectorAll('[data-view="fit"],[data-view="zoom"]').forEach((x) => x.classList.toggle("on", x === b));
          viewer.setFit(mode === "fit");
        }
      } else if (b.hasAttribute("data-combo")) {
        const keys = el.querySelector(".combo").value.trim();
        if (keys) await input({ action: "key", keys });
      } else if (b.hasAttribute("data-send-enter")) {
        const f = el.querySelector(".typebar input");
        if (f.value) await input({ action: "type", text: f.value });
        await input({ action: "key", keys: "Return" });
        f.value = "";
      }
    } catch {
      // toast already shown
    } finally {
      b.classList.remove("busy");
    }
  });

  el.querySelector(".typebar").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target.elements.text;
    if (!f.value) return;
    try {
      await input({ action: "type", text: f.value });
      f.value = "";
    } catch {
      // toast already shown
    }
  });
}

/** Full screen for the desktop plus its controls. iPhone Safari has no element full screen: fill the window instead. */
export function toggleFull(stage) {
  if (document.fullscreenElement) return document.exitFullscreen();
  if (stage.requestFullscreen && !stage.classList.contains("full")) {
    stage.requestFullscreen().catch(() => stage.classList.toggle("full"));
  } else {
    stage.classList.toggle("full");
  }
}
