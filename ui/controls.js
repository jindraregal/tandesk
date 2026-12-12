// Touch controls for driving a desktop from a phone: everything that's one mouse move or
// shortcut away on a computer but awkward through a remote screen. Keys, scrolling, clicks
// and clipboard go through the server (xdotool on the desktop), so they behave exactly like
// a real keyboard and mouse at the spot you last tapped.
import { icon } from "/icons.js";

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

// The keys that are one press on a computer but awkward through a remote screen on a phone: always in
// reach while driving. The rest are under More.
const QUICK = [
  ["Esc", "Escape"],
  ["Tab", "Tab"],
  ["⌫", "BackSpace"],
  ["←", "Left"],
  ["↑", "Up"],
  ["↓", "Down"],
  ["→", "Right"],
  ["Copy", { copy: true }],
  ["Paste", { paste: true }],
  ["Select all", "ctrl+a"],
  ["Undo", "ctrl+z"],
  ["Right-click", { click: "right" }],
  ["Back", "alt+Left"],
];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * Mount the control panel into `el`: a text box that types on the desktop, a row of the keys a phone
 * lacks, and More with every key, the view modes and any key combination. `viewer` is the object from
 * mountViewer (for zoom/pan). `toast(msg)` shows feedback; `enabled()` says whether the human currently drives.
 */
export function mountControls(el, vm, { viewer, toast = () => {}, enabled = () => true }) {
  el.classList.add("controls");
  el.innerHTML = `
    <form class="typebar" autocomplete="off">
      <input name="text" placeholder="Type on the desktop" aria-label="Text to type on the desktop" enterkeyhint="send" autocapitalize="off" autocorrect="off" spellcheck="false">
      <button type="submit" class="icon" title="Type it" aria-label="Type it">${icon.send}</button>
      <button type="button" class="icon" data-send-enter title="Type it and press Enter (empty: just Enter)" aria-label="Type it and press Enter">${icon.enter}</button>
    </form>
    <div class="keyrow">
      <div class="keystrip">${QUICK.map(([label], i) => `<button type="button" class="key" data-q="${i}">${esc(label)}</button>`).join("")}</div>
      <button type="button" class="key" data-more aria-expanded="false">More</button>
    </div>
    <div class="more" hidden>
      <div class="row">
        <div class="seg" role="group" aria-label="View">
          <button type="button" data-view="fit" class="on">Fit</button><button type="button" data-view="zoom">1:1</button>
        </div>
        <button type="button" class="key" data-view="pan" title="Drag moves the view instead of the mouse">Pan</button>
      </div>
      ${GROUPS.map(
        (g) => `
        <div class="ctl-group">
          <span class="small muted">${g.label}</span>
          <div class="keys-wrap">${g.keys.map(([label], i) => `<button type="button" class="key" data-g="${g.label}" data-i="${i}">${esc(label)}</button>`).join("")}</div>
        </div>`,
      ).join("")}
      <div class="combo-row">
        <input class="combo" placeholder="Other keys, e.g. ctrl+shift+t" aria-label="Key combination" autocapitalize="off" autocorrect="off" spellcheck="false">
        <button type="button" data-combo>Press</button>
      </div>
      <p class="small muted ctl-help">Tap the screen to click. Two-finger tap right-clicks, and two-finger drag scrolls. The keys act where you last tapped.</p>
    </div>`;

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
      if (b.dataset.q) {
        b.classList.add("busy");
        await run(QUICK[Number(b.dataset.q)][1]);
      } else if (b.dataset.g) {
        const g = GROUPS.find((x) => x.label === b.dataset.g);
        b.classList.add("busy");
        await run(g.keys[Number(b.dataset.i)][1]);
      } else if (b.hasAttribute("data-more")) {
        const more = el.querySelector(".more");
        more.hidden = !more.hidden;
        b.classList.toggle("on", !more.hidden);
        b.setAttribute("aria-expanded", String(!more.hidden));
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
