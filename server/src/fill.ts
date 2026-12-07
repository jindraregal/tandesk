// Filling a field by hand from the vault. The owner drives a desktop, taps a sign-in field in the live
// view and picks a saved sign-in under it; their device opens it and sends the username, the password
// or both, and this types them where the cursor is: into that field, for both also into the other field
// of its form, then presses Enter. Over CDP like a sign-in, never through the desktop's own keyboard
// (xdotool), whose arguments other processes on the desktop can read. A password goes only into a
// password field, and only on an https page of the sign-in's site or a host the owner confirmed.
import type { ElementHandle, Frame, JSHandle, Page } from "playwright-core";
import { Misplaced, within, wipe } from "./autologin.ts";
import { UserError } from "./core.ts";

export type FillWhat = "username" | "password" | "all";
export type FillOutcome =
  | { status: "filled"; filled: ("username" | "password")[]; entered: boolean; host: string }
  /** The field is on a page outside the sign-in's site: nothing was typed; ask the owner about this host. */
  | { status: "confirm"; host: string };

type Picked = { user: boolean; pass: boolean; error: "" | "nofield" | "other" | "nouser" | "nopass" };

const SAY: Record<Exclude<Picked["error"], "">, string> = {
  nofield: "Tap the sign-in field in the live view first, then fill it.",
  other: "The cursor is in a field that isn't for a username or password. Tap the right field first.",
  nouser: "There is no username field by the cursor. Tap the username field first.",
  nopass: "There is no password field by the cursor. Tap the password field first: Tandesk types a password only into one.",
};
const CHANGED = "The page changed before Tandesk could type. Tap the field and try again.";

/**
 * Runs in the field's frame. It starts from the field with the cursor, else from the frame's first
 * shown password field. A username goes into a text field (that one, or the nearest before it in its
 * form), a password into a password field (that one, or the nearest after it). Marks the fields to
 * type into with `mark` + "u" / "p".
 */
function pick({ start, what, mark }: { start: Element | null; what: FillWhat; mark: string }): Picked {
  const TEXT = ["text", "email", "tel", "number"];
  const shown = (x: HTMLInputElement) => !x.disabled && !x.readOnly && x.getClientRects().length > 0;
  const input = (x: Element | null | undefined): x is HTMLInputElement => !!x && x.tagName === "INPUT";
  const isPass = (x: Element | null | undefined) => input(x) && x.type === "password";
  const isUser = (x: Element | null | undefined) => input(x) && TEXT.includes(x.type);
  const none = (error: Picked["error"]): Picked => ({ user: false, pass: false, error });
  let field: HTMLInputElement | null = null;
  if (input(start) && (isPass(start) || isUser(start))) field = start;
  else if (start && (start.tagName === "INPUT" || start.tagName === "TEXTAREA" || start.tagName === "SELECT" || (start as HTMLElement).isContentEditable)) return none("other");
  else field = [...document.querySelectorAll("input")].find((x) => isPass(x) && shown(x)) ?? null;
  if (!field) return none("nofield");
  const root = (field.form ?? field.getRootNode()) as ParentNode;
  const all = [...root.querySelectorAll("input")].filter((x) => x === field || shown(x));
  const at = all.indexOf(field);
  const user = isUser(field) ? field : (all.slice(0, at).reverse().find(isUser) ?? null);
  const pass = isPass(field) ? field : (all.slice(at + 1).find(isPass) ?? null);
  const u = what === "password" ? null : user;
  const p = what === "username" ? null : pass;
  if (!u && !p) return none(what === "password" ? "nopass" : what === "username" ? "nouser" : "nofield");
  u?.setAttribute("data-tandesk-fill", `${mark}u`);
  p?.setAttribute("data-tandesk-fill", `${mark}p`);
  return { user: !!u, pass: !!p, error: "" };
}

/** The element with the cursor and its frame, through iframes and open shadow roots. */
async function focused(page: Page): Promise<{ frame: Frame; el: ElementHandle<Node> | null }> {
  let frame = page.mainFrame();
  for (let depth = 0; depth < 6; depth++) {
    const handle = (await within(
      frame.evaluateHandle(() => {
        let a = document.activeElement;
        while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
        return a === document.body || a === document.documentElement ? null : a;
      }),
    )) as JSHandle<Node | null>;
    const el = handle.asElement();
    if (!el) {
      await handle.dispose();
      return { frame, el: null };
    }
    if (!(await within(el.evaluate((e) => (e as Element).tagName === "IFRAME" || (e as Element).tagName === "FRAME")))) return { frame, el };
    const child = await within(el.contentFrame());
    await el.dispose();
    if (!child) throw new UserError("Tandesk can't reach the field with the cursor. Tap it again, or type in the live view.");
    frame = child;
  }
  throw new UserError(SAY.nofield);
}

const hostOf = (url: string) => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? u.hostname : "";
  } catch {
    return "";
  }
};

/** Types `text` into `field` as keystrokes would, replacing what it held; clears it everywhere if it went elsewhere. */
async function typeInto(page: Page, field: ElementHandle<Node>, text: string, password: boolean, guard: (url: string) => boolean) {
  await within(field.focus());
  const at = await within(
    field.evaluate((e, password) => {
      const input = e as HTMLInputElement;
      let a = document.activeElement;
      while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
      if (input.tagName !== "INPUT" || a !== input || (input.type === "password") !== password) return null;
      input.select();
      return location.href;
    }, password),
  );
  if (!at || !guard(at)) throw new UserError(CHANGED);
  await within(page.keyboard.insertText(text));
  const landed = await within(
    field.evaluate(
      (e, { text, password }) => {
        const input = e as HTMLInputElement;
        if (!input.isConnected || input.tagName !== "INPUT" || (input.type === "password") !== password) return false;
        const v = input.value;
        if (password) return v === text || (input.maxLength > 0 && v === text.slice(0, input.maxLength));
        const bare = (s: string) => s.replace(/[\s\-()./]/g, "").toLowerCase();
        return bare(v).includes(bare(text)) || (input.maxLength > 0 && v.length >= input.maxLength && bare(text).startsWith(bare(v)));
      },
      { text, password },
    ),
  ).catch(() => false);
  if (!landed) {
    for (const f of page.frames()) await within(f.evaluate(wipe, text)).catch(() => {});
    throw new Misplaced();
  }
}

/**
 * Types a sign-in's username, password or both where the cursor is in `page` (see pick), and for
 * "all" presses Enter after. `allowed(url)`: the page with the field may get this sign-in; when it
 * may not, nothing is typed and the answer names its host. `live()` is asked again before each text.
 */
export async function fillFocused(
  page: Page,
  what: FillWhat,
  creds: { username: string; password: string },
  opts: { allowed: (url: string) => boolean; live: () => boolean },
): Promise<FillOutcome> {
  const mark = `f${Math.random().toString(36).slice(2, 10)}`;
  const { frame, el } = await focused(page);
  try {
    const picked = await within(frame.evaluate(pick, { start: el as ElementHandle<Element> | null, what, mark }));
    if (picked.error) throw new UserError(SAY[picked.error]);
    const host = hostOf(frame.url());
    if (!host) throw new UserError("Tandesk fills sign-ins only into https pages.");
    if (!opts.allowed(frame.url())) return { status: "confirm", host };
    const guard = (url: string) => opts.live() && hostOf(url) === host && opts.allowed(url);
    const filled: ("username" | "password")[] = [];
    for (const kind of ["username", "password"] as const) {
      const text = creds[kind];
      if (!text || !(kind === "username" ? picked.user : picked.pass)) continue;
      const field = await within(frame.$(`[data-tandesk-fill="${mark}${kind[0]}"]`));
      if (!field) throw new UserError(CHANGED);
      try {
        await typeInto(page, field, text, kind === "password", guard);
      } finally {
        await field.dispose().catch(() => {});
      }
      filled.push(kind);
    }
    if (!filled.length) throw new UserError(what === "username" ? SAY.nouser : SAY.nopass);
    let entered = false;
    if (what === "all") {
      if (!guard(frame.url())) throw new UserError(CHANGED);
      await within(page.keyboard.press("Enter"));
      entered = true;
    }
    return { status: "filled", filled, entered, host };
  } finally {
    await el?.dispose().catch(() => {});
    await frame
      .evaluate((mark) => document.querySelectorAll(`[data-tandesk-fill^="${mark}"]`).forEach((x) => x.removeAttribute("data-tandesk-fill")), mark)
      .catch(() => {});
  }
}
