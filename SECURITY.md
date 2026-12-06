# Security

Tandesk hands an AI model a computer, a browser you sign in on, and a way to ask you for more
rights. Problems here matter, so please report them.

## Reporting a vulnerability

Use **Report a vulnerability** under this repository's *Security* tab (GitHub private vulnerability
reporting). Please don't open a public issue for something exploitable.

Say what you did, what happened and what you expected; a command or a short script that shows it
is the best report. This is a small project without a bounty; every report is read, and you are
credited in the fix unless you prefer not to be.

Only the latest commit on `main` is supported.

## What counts

The threat model is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) ("Access model" and "Keeping
what you type away from Claude"). In short, these are meant to hold, and breaking one is a
vulnerability:

- Without the owner's password or an API key, nothing but the sign-in page and `/healthz` answers.
- An API key or a desktop key never gives the owner's rights: approving access, root or deletion,
  managing keys and egress routes, reading upstream proxy credentials.
- A desktop can't reach the control plane, the Docker socket or another desktop.
- Claude's shell user can't read the screen user's files, the screen, or Chromium's DevTools port,
  can't pose as the screen, DevTools or the desktop's proxy, and has no root until the owner grants it.
- Nothing of a deleted desktop (keys, approvals, handoffs, file links, its home) carries over to a
  new desktop with the same name.
- While a human drives, the screen and browser tools return nothing.
- A handoff link works once, for one desktop, and ends with the handoff.

These are known limits, listed under "What remains" in the same document, and not vulnerabilities
by themselves:

- Claude drives the screen user's desktop, so a Claude that tries can run programs as that user
  through the GUI. A desktop is one trust zone.
- Claude can act as you on sites you are signed in to on that desktop.
- With root turned on, Claude has everything in that desktop.
- A compromised control plane can reach the host through Docker.
- Desktops are containers. gVisor (`DESKTOP_RUNTIME=runsc`) narrows that; it is not a VM.

A new way to reach one of the first list through one of the second is still worth a report.

## Running it safely

- Put it behind HTTPS and keep `ADMIN_PASSWORD` long and random (the installer generates one).
- Create one API key per client, and revoke the ones you don't use.
- Prefer a dedicated host, with gVisor for desktops.
- Keep sensitive accounts on their own desktop, or off Tandesk.
