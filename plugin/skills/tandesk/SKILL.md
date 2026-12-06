---
name: tandesk
description: Use when a task needs a real computer Claude can keep using over time — logging into websites, browsing with a persistent session, running long jobs, installing Linux apps, GUI automation, or anything that would otherwise need the user's own machine. Drives Tandesk's durable named desktops through the tandesk MCP tools.
---

# Tandesk: your own durable desktop

Tandesk gives you named Linux desktops (Xfce + Chromium + root shell) that keep running between
conversations. The user watches them live from a phone app, approves access and takes over when
needed.

## Pick or make a desktop

1. `vm_list` — see what exists and what this session can use.
2. Reuse a desktop that fits (same project, same logins). If the user gave you a key earlier, pass
   `key=`. If it's someone else's, `vm_request_access` with a one-line reason, then keep polling with
   `approval_id` until approved or denied.
3. Otherwise `vm_create` with a short purposeful name (`invoices`, `linkedin-research`).
   **Save the returned key** where you'll find it again (project notes, CLAUDE.md, memory) — never
   in a public place.

## Do the work, cheapest tool first

| Need | Tool |
| --- | --- |
| Shell, scripts, CLIs, downloads | `exec` (bash as an unprivileged user, no sudo; `background=true` for long jobs) |
| Install software | `install_apps` (apt, runs as root for you); user-level `pip install --user`, `npm` in your home, AppImages via `exec` |
| Truly need root | `vm_request_root` with a reason. The owner approves; until then `as_root` is refused |
| Web pages | `browser_navigate` → `browser_snapshot` → `browser_act` with Playwright selectors (`role=button[name="Save"]`, `text=Next`, `label=Email`) |
| Pull data out of a page | `browser_eval` |
| Upload a file to a website | `browser_upload` with the file's absolute path (from `file_write` / `file_list`) and the upload field or its button. Never drive the native file dialog |
| Native GUI apps | `desktop_screenshot` + `desktop_action` (xdotool coordinates on 1280×800) |
| Files to/from the desktop | `file_read`/`file_write`; `file_link` + curl for big files; `~/Shared` is visible to the user in the app |
| Different exit IP | `vm_set_proxy` with a configured proxy name |

Take a fresh snapshot/screenshot after anything that changes the page before acting again.

## Hand over to the human — don't push through

Call `request_human` instead of trying yourself when you hit:
- a captcha or "are you human" check,
- a login, password, 2FA or passkey prompt,
- payment details, legal consent, or anything irreversible on the user's behalf.

Show the returned link to the user verbatim (they also get a push notification), then loop on
`wait_for_human` until `done`. Read the note they leave, take a snapshot, continue.

While a human has taken over, screen and browser tools are paused (you can't see what they type).
Shell and file tools keep working. Wait for the hand-back, then take a fresh snapshot.

Browser downloads land in `~/Shared/Downloads`, where your shell can read them.

## Etiquette

- Other sessions may share a desktop: use your own browser tab (`browser_tabs new`) for parallel
  work, and don't close tabs you didn't open.
- Put desktops to sleep when you pause (`vm_power sleep`: instant, everything stays open) or stop
  them when done for a while (`vm_power stop`: frees memory). Any tool call wakes or starts them;
  if the resource budget is full, stop one you don't need.
- `vm_rename` gives a desktop a clearer name; keys keep working.
- `vm_delete` always asks the user; only suggest it when they're done with the desktop for good.
