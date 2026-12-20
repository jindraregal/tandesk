// Screen-level control: screenshots and xdotool input on display :1.
import { setTimeout as sleep } from "node:timers/promises";
import { MOUSE_DEFAULTS, afterClick, route, walkArgs, type Box, type MouseOptions, type Point } from "./cursor.ts";
import { UserError } from "./core.ts";
import type { DockerApi } from "./docker.ts";

export type DesktopAction =
  | { action: "click" | "double_click" | "right_click" | "middle_click" | "move"; x: number; y: number }
  | { action: "drag"; x: number; y: number; to_x: number; to_y: number }
  | { action: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; amount?: number }
  | { action: "type"; text: string }
  | { action: "key"; keys: string }
  | { action: "clipboard_set"; text: string }
  | { action: "clipboard_get" }
  | { action: "launch"; command: string };

export type HumanInput =
  | { action: "key"; keys: string }
  | { action: "type"; text: string }
  | { action: "scroll"; direction: "up" | "down" | "left" | "right"; amount?: number }
  | { action: "click"; button: "left" | "right" | "middle" | "double" }
  | { action: "clipboard_set"; text: string; paste?: boolean }
  | { action: "clipboard_get" };

const int = (n: number) => String(Math.round(n));

const SHOT = "/home/desk/.tandesk-shot.png";

/**
 * xdotool's own commands. `xdotool key` stops at an argument that names one (in any case) and runs
 * it with the arguments after it, so "a exec xterm" would start a program as the screen user.
 */
const XDOTOOL_COMMANDS = new Set(
  (
    "behave behave_screen_edge click exec get_desktop get_desktop_for_window get_desktop_viewport get_num_desktops " +
    "getactivewindow getdisplaygeometry getmouselocation getwindowclassname getwindowfocus getwindowgeometry " +
    "getwindowname getwindowpid help key keydown keyup mousedown mousemove mousemove_relative mouseup search " +
    "selectwindow set_desktop set_desktop_for_window set_desktop_viewport set_num_desktops set_window sleep type " +
    "version windowactivate windowclose windowfocus windowkill windowmap windowminimize windowmove windowquit " +
    "windowraise windowreparent windowsize windowstate windowunmap"
  ).split(" "),
);
const COMBO = /^[\p{L}\p{N}_]+(\+[\p{L}\p{N}_]+)*$/u;

/** Key combos ("ctrl+l", "Return", or several: "ctrl+a BackSpace") as xdotool arguments. Anything else is refused. */
export function keyArgs(keys: string): string[] {
  const combos = keys.split(/\s+/).filter(Boolean);
  if (!combos.length || combos.length > 30) throw new UserError("keys: give 1 to 30 key combos, e.g. ctrl+l or ctrl+a BackSpace.");
  for (const c of combos) {
    if (!COMBO.test(c) || XDOTOOL_COMMANDS.has(c.toLowerCase())) {
      throw new UserError(`"${c.slice(0, 40)}" is not a key combo. Use key names joined by +, e.g. ctrl+l, Return, ctrl+a BackSpace. For text, use type.`);
    }
  }
  return combos;
}

export function createDesktop(docker: DockerApi) {
  async function screenshot(vm: string): Promise<Buffer> {
    // In the screen user's own home (mode 700), never /tmp: Claude's shell must not be able to read
    // the last picture of the screen, or put a link of its own where the next one is written.
    const r = await docker.exec(vm, ["sh", "-c", `scrot -o -z ${SHOT} && cat ${SHOT}`], { as: "desk", timeoutSeconds: 20 });
    if (r.exitCode !== 0) throw new Error(`screenshot failed: ${r.stderr.toString().trim()}`);
    return r.stdout;
  }

  async function xdo(vm: string, args: string[]) {
    const r = await docker.exec(vm, ["xdotool", ...args], { as: "desk", timeoutSeconds: 60 });
    if (r.exitCode !== 0) throw new Error(`xdotool: ${r.stderr.toString().trim()}`);
  }

  /** Where the pointer is and how big the screen is; null if xdotool can't tell. */
  async function pointer(vm: string): Promise<{ at: Point; screen: { width: number; height: number } } | null> {
    const r = await docker.exec(vm, ["sh", "-c", "xdotool getmouselocation --shell && xdotool getdisplaygeometry"], { as: "desk", timeoutSeconds: 10 }).catch(() => null);
    const m = r?.exitCode === 0 ? r.stdout.toString().match(/X=(\d+)\s+Y=(\d+)[\s\S]*?^(\d+) (\d+)$/m) : null;
    return m ? { at: { x: +m[1], y: +m[2] }, screen: { width: +m[3], height: +m[4] } } : null;
  }

  /**
   * xdotool arguments that bring the pointer to `to`: ghost-cursor's path from where it is when the
   * owner's mouse options say smooth (with overshoot when `box` is a target), else a jump.
   */
  async function walk(vm: string, to: Point, o: MouseOptions, box?: Box): Promise<string[]> {
    const p = o.smooth ? await pointer(vm) : null;
    return p ? walkArgs(route(p.at, to, o, box), p.screen) : ["mousemove", int(to.x), int(to.y)];
  }

  /** Bring the visible pointer to a screen point (a browser target), if it is on the screen. */
  async function glide(vm: string, to: Point, o: MouseOptions, box?: Box): Promise<void> {
    const p = await pointer(vm);
    if (!p || to.x < 0 || to.y < 0 || to.x >= p.screen.width || to.y >= p.screen.height) return;
    await xdo(vm, walkArgs(route(p.at, to, o, box), p.screen));
  }

  const secs = (ms: number) => (ms / 1000).toFixed(3);

  /** Returns text for clipboard_get, otherwise a short confirmation. o: the desktop's mouse options. */
  async function act(vm: string, a: DesktopAction, o: MouseOptions = { ...MOUSE_DEFAULTS, smooth: false }): Promise<string> {
    switch (a.action) {
      case "move":
        await xdo(vm, await walk(vm, a, o));
        return `moved to ${int(a.x)},${int(a.y)}`;
      case "click":
      case "double_click":
      case "right_click":
      case "middle_click": {
        const button = a.action === "right_click" ? "3" : a.action === "middle_click" ? "2" : "1";
        const repeat = a.action === "double_click" ? ["--repeat", "2", "--delay", "80"] : [];
        if (!o.smooth) await xdo(vm, ["mousemove", int(a.x), int(a.y), "click", ...repeat, button]);
        else {
          // GhostCursor.click: hesitate, press, waitForClick, release; then the pause after a click.
          const press = ["mousedown", button, "sleep", secs(o.waitForClick), "mouseup", button];
          await xdo(vm, [...(await walk(vm, a, o)), "sleep", secs(o.hesitate), ...press, ...(a.action === "double_click" ? ["sleep", "0.080", ...press] : [])]);
          await sleep(afterClick(o));
        }
        return `${a.action} at ${int(a.x)},${int(a.y)}`;
      }
      case "drag":
        await xdo(vm, o.smooth
          ? [...(await walk(vm, a, o)), "mousedown", "1", ...walkArgs(route(a, { x: a.to_x, y: a.to_y }, o)), "mouseup", "1"]
          : ["mousemove", int(a.x), int(a.y), "mousedown", "1", "mousemove", "--sync", int(a.to_x), int(a.to_y), "mouseup", "1"]);
        return `dragged ${int(a.x)},${int(a.y)} → ${int(a.to_x)},${int(a.to_y)}`;
      case "scroll": {
        const button = { up: "4", down: "5", left: "6", right: "7" }[a.direction];
        await xdo(vm, [...(await walk(vm, a, o)), "click", "--repeat", String(a.amount ?? 3), "--delay", "30", button]);
        if (o.smooth) await sleep(o.scrollDelay);
        return `scrolled ${a.direction}`;
      }
      case "type":
        await xdo(vm, ["type", "--delay", "8", "--", a.text]);
        return `typed ${a.text.length} chars`;
      case "key":
        // "ctrl+l", "Return", or several space-separated: "ctrl+a BackSpace"
        await xdo(vm, ["key", "--delay", "40", "--", ...keyArgs(a.keys)]);
        return `pressed ${a.keys}`;
      case "clipboard_set": {
        const r = await docker.exec(vm, ["sh", "-c", "xclip -selection clipboard -i >/dev/null 2>&1"], { as: "desk", stdin: Buffer.from(a.text), timeoutSeconds: 10 });
        if (r.exitCode !== 0) throw new Error(r.stderr.toString());
        return "clipboard set";
      }
      case "clipboard_get": {
        const r = await docker.exec(vm, ["xclip", "-selection", "clipboard", "-o"], { as: "desk", timeoutSeconds: 10 });
        return r.exitCode === 0 ? r.stdout.toString("utf8") : "(clipboard empty)";
      }
      case "launch": {
        // Detached GUI app (e.g. "gimp", "libreoffice --calc") as Claude's user, on its
        // untrusted X cookie: it can draw windows but not read keys or other windows.
        await docker.exec(vm, ["bash", "-lc", `setsid nohup ${a.command} >~/.launch.log 2>&1 &`], { as: "agent", timeoutSeconds: 10 });
        return `launched ${a.command}`;
      }
    }
  }

  /**
   * Input from the human's phone controls: keys, typing, scrolling and clicks at wherever the
   * pointer is (the last tap), plus clipboard sync. Runs as `desk`, like all screen control.
   */
  async function humanInput(vm: string, a: HumanInput): Promise<string> {
    switch (a.action) {
      case "key":
        if (a.keys.length > 80) throw new UserError("bad key combo");
        await xdo(vm, ["key", "--clearmodifiers", "--delay", "30", "--", ...keyArgs(a.keys)]);
        return "ok";
      case "type":
        await xdo(vm, ["type", "--delay", "8", "--", a.text.slice(0, 5000)]);
        return "ok";
      case "scroll": {
        const button = { up: "4", down: "5", left: "6", right: "7" }[a.direction];
        await xdo(vm, ["click", "--repeat", String(Math.min(Math.max(a.amount ?? 5, 1), 30)), "--delay", "20", button]);
        return "ok";
      }
      case "click": {
        const args = a.button === "double" ? ["click", "--repeat", "2", "--delay", "80", "1"] : ["click", a.button === "right" ? "3" : a.button === "middle" ? "2" : "1"];
        await xdo(vm, args);
        return "ok";
      }
      case "clipboard_set":
        await act(vm, { action: "clipboard_set", text: a.text });
        if (a.paste) await xdo(vm, ["key", "--clearmodifiers", "ctrl+v"]);
        return "ok";
      case "clipboard_get":
        return act(vm, { action: "clipboard_get" });
    }
  }

  return { screenshot, act, humanInput, glide };
}

export type Desktop = ReturnType<typeof createDesktop>;
