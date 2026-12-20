# Tandesk

**Durable, named virtual PCs for Claude.** Plug one MCP server into any Claude (Code, Desktop,
claude.ai) and it gets its own Linux desktops that keep running between conversations: Chromium
with persistent logins, a shell, files both ways. You watch them live from a phone app, approve
when another session wants in, and take over the mouse when Claude hits a captcha or a login.

It is a small self-hosted service: one Node process plus one container per desktop.

```
 Claude Code ─┐                      ┌──────────── tandesk (Node) ────────────┐
 Claude.ai  ──┼── MCP (HTTP) ──────▶ │  26 tools · approvals · handoffs · PWA │
 Desktop    ──┘                      └───────┬───────────────────────┬────────┘
                                             │ Docker API            │ HTTPS + WSS
                               ┌─────────────▼──────────┐    ┌───────▼────────┐
                               │ tandesk-<name>         │    │ your phone     │
                               │ Xvnc · Xfce · Chromium │    │ (installed PWA)│
                               │ gost proxy · 2 users   │    │ watch · approve│
                               │ /home (kept)           │    │ take over      │
                               └────────────────────────┘    └────────────────┘
```

## Why it exists

Claude can already run code in a sandbox and click through a browser. What it lacks for real
errands is a computer that is still there tomorrow: the same machine, still signed in to the same
sites, with last week's files on it, that a second conversation can pick up where the first one
stopped.

The services built for agents mostly solve a different problem. They hand out thousands of
short-lived sandboxes or browsers through an SDK, bill them by the second, and leave the human
side (who gets told when the agent is stuck at a login, who may use which machine) to the
application you build on top. That is right for a product that runs agents for its customers. It
is a lot of machinery when you want to give your own assistant a PC.

Tandesk is that PC, as plainly as it can be built:

- **A desktop has a name and stays.** `invoices` is the same machine next month. It sleeps when
  idle, wakes on the next tool call and patches itself in between.
- **You are in the loop from your phone.** A push notification when Claude needs an approval or
  your hands, a live view, and one tap to take over. While you drive, Claude's screen and browser
  tools are paused.
- **It runs on a machine you own.** No account, no relay, no meter. One container for the control
  plane, one per desktop, state in one directory you can copy to another host.
- **It speaks MCP and nothing else.** No SDK to integrate: add one URL to Claude Code, claude.ai or
  Claude Desktop.

## How it compares

Checked in November 2026 against each project's own documentation. They move fast, so treat this
as a map and follow the links. Corrections are welcome.

| | What it is | Where it runs | What the agent gets | What stays between sessions | Human in the loop |
| --- | --- | --- | --- | --- | --- |
| **Tandesk** | Named desktops for Claude over MCP | Your machine or server (Docker, optionally gVisor). Apache-2.0 | Full Linux desktop: Chromium with your logins, shell, files, an egress route per desktop | Everything. A desktop lives until you delete it and sleeps while idle | Phone app with push: approve access, root and deletes, watch live, take over. Claude's screen tools pause while you drive |
| [Cua Spaces](https://cua.ai) | Desktops on your own computer that agents use and you watch | Your machines. Source-available (FSL), optional account and relay for remote access | Linux, macOS or Windows desktops over MCP, CLI or SDK | Named spaces persist; checkpoints and forks | Desktop app to watch and step in; a phone app is experimental |
| [E2B](https://e2b.dev) | Cloud sandboxes for agents, with a desktop variant for computer use | Hosted Firecracker microVMs; the infrastructure is open source | A sandbox or Linux desktop through an SDK | Pause, resume and snapshots; running time capped by plan | A stream URL you can click into. Approvals and notifications are yours to build |
| [Daytona](https://www.daytona.io) | Infrastructure for running AI-generated code, with computer-use desktops | Hosted containers or VMs | Sandboxes and Linux or Windows desktops through an SDK or MCP | Stop, archive and snapshots | VNC from the dashboard |
| [Browserbase](https://www.browserbase.com), [Kernel](https://www.kernel.sh), [Steel](https://steel.dev), [Hyperbrowser](https://www.hyperbrowser.ai), [Browser Use](https://browser-use.com) | Cloud browsers for agents | Hosted (Steel and Kernel's browser images can be self-hosted) | A browser over CDP, SDK or MCP. No desktop, no shell | Sessions end after minutes to hours; profiles keep cookies | A live view a person can click into. Telling that person is your job |
| [Modal Sandboxes](https://modal.com/docs/guide/sandboxes) | Containers for untrusted code | Hosted, gVisor | A headless sandbox through an SDK | Up to 24 hours, then filesystem snapshots | None |
| [Fly.io Sprites](https://fly.io/sprites) | Persistent VMs for agents | Hosted microVMs | A headless Linux VM over API or MCP | A persistent disk; idles and wakes on request; checkpoints | None |
| [GitHub Codespaces](https://github.com/features/codespaces) | Cloud development environments for people | A hosted VM per codespace | VS Code or SSH; a GUI only if you add one | Stops when idle, deleted after 30 unused days by default | Not its job |
| [Anthropic's computer-use demo](https://github.com/anthropics/claude-quickstarts/tree/main/computer-use-demo) | Reference container for the computer-use tool | Docker, on your machine | A Linux desktop with its own agent loop | Nothing | noVNC |

**What is different here.** The combination, more than any single part: a full desktop with a
signed-in browser, a shell and files as *one durable unit with a name*; approvals and takeover that
reach you on your phone without building anything; and all of it in a few thousand lines you can
read and run yourself. Each part exists elsewhere. Browser services keep cookies in profiles, E2B
and Daytona offer desktops, Cua Spaces is self-hosted with a similar idea. None of the hosted ones
notifies you and asks for your approval out of the box.

**Where the others are better.** Isolation (a microVM per sandbox is a stronger wall than a
container, even under gVisor), scale and start-up time, memory snapshots and forks, SDKs for
several languages, managed residential proxies and captcha handling, Windows and macOS desktops,
and compliance paperwork. If you need a thousand sandboxes for your users, use one of them. If you
want one to ten machines for your own Claude, read on.

## What Claude can do

| | Tools |
| --- | --- |
| **Desktops** | `vm_create` (returns a key, no approval), `vm_list`, `vm_request_access` (owner approves on phone), `vm_power`, `vm_resize`, `vm_look`, `vm_mouse`, `vm_auto_sleep`, `vm_rename`, `vm_delete` (always approved), `vm_set_proxy`, `vm_request_root` (owner approves) |
| **Terminal** | `exec` (bash as an unprivileged user, background jobs), `install_apps` (apt) |
| **Files** | `file_read`, `file_write`, `file_list`, `file_link` (signed URL for big files, `curl -T` / `curl -O`) |
| **Browser** | `browser_navigate`, `browser_snapshot` (ARIA tree), `browser_act` (Playwright selectors), `browser_screenshot`, `browser_eval`, `browser_tabs`, `browser_upload` (attach desktop files to a page, no file dialog) |
| **Pixels** | `desktop_screenshot`, `desktop_action` (click/drag/scroll/type/key/clipboard/launch) |
| **Humans** | `request_human` (one-time takeover link + push), `wait_for_human` |

The browser tools drive the *same* Chromium you see in the live view, so a login you do by hand is
the login Claude uses next.

## The app (PWA)

`https://<your host>/`: desktops with live thumbnails, pending approvals, "needs you" handoffs, a
live noVNC view with **Take over / Hand back to Claude**, files in `~/Shared` (upload/download), activity log,
proxy switch. Add it to your phone's home screen and turn on notifications: access requests and
handoffs arrive as push notifications.

<p align="center">
  <img src="docs/images/app-phone.png" width="820" alt="The app on a phone: Claude asks for a sign-in and for access; signing in to the desktop's browser with a saved sign-in, the text box and phone keys below the live view; the Sign-ins page">
</p>

**Sign-ins.** Save passwords on the Sign-ins page (the key on the home screen). They are encrypted in your browser
for your devices' keys, and the server keeps only ciphertext. When Claude asks you to sign in, tap
**Sign in** next to the account (Google, Instagram, Lidl, any other site) in the handoff: Tandesk types the password
into the desktop's browser while Claude's screen tools are off, you do the 2FA, and the handoff ends
by itself once you're in. The same panel shows up when you take a desktop over in the app, with the
sign-ins for the site open in the desktop first. Tap an account's name for **Username**,
**Password** and **All + Enter**, which type it into the field you tapped, for pages the steps
don't fit. Under the live view a text box and the keys a phone lacks (Esc, Tab, arrows, copy, paste)
stay in reach; the rest is under **More**. For a site without built-in steps, Tandesk learns which fields and buttons to use
the first time (with
Claude if `ANTHROPIC_API_KEY` is set, which never sees a password or anything typed) and replays them
after. Signing in by hand instead? Tap **Capture sign-in** first: Tandesk notes the site, the fields and
the password (sealed for your devices at once, never the 2FA code) and offers it as one tap next time.
Details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#sign-in-vault).

<p align="center">
  <img src="docs/images/app-desktop.png" width="820" alt="The app in a computer's browser: the live desktop on the left; the sign-ins for the open site, the text box and keys on the right">
</p>

## Run it

**On your own Mac, Windows or Linux machine** (needs Docker Desktop or Docker Engine):

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/jindraregal/tandesk/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/jindraregal/tandesk/main/scripts/install.ps1 | iex
```

The installer puts a compose file and `.env` with a generated password in `~/.tandesk`, pulls the
prebuilt images `ghcr.io/jindraregal/tandesk/server` and `ghcr.io/jindraregal/tandesk/desktop` and
starts Tandesk on `http://localhost:8080`; sign in with the
`ADMIN_PASSWORD` from `~/.tandesk/.env`. Desktops run in your local Docker, and Claude Code on the
same machine can [connect](#connect-claude) right away. claude.ai, Claude Desktop, your phone and
other machines need an `https://` address, so set that up before you connect them: expose the port
with a tunnel you run yourself (Cloudflare Tunnel, Tailscale Funnel, …), set `PUBLIC_URL` in
`~/.tandesk/.env` to its `https://` address and apply it with
`cd ~/.tandesk && docker compose up -d`. From then on, sign in at that address: with an `https://`
`PUBLIC_URL`, browsers keep the sign-in only over https. Re-running the installer upgrades and
keeps your data.

The installer's `.env` suits a machine you also use for other things, so a few values differ from
the defaults in [Configuration](#configuration): `DEFAULT_SIZE=small`, `IDLE_STOP_MINUTES=120`,
`RESOURCE_CPU_PERCENT=50` and `RESOURCE_MEMORY_PERCENT=75`. On a machine with 2 CPUs, 50% leaves
room for one small desktop; if Tandesk has the machine to itself, raise them
([Limits](docs/DEPLOY.md#3-harden-the-host)). On Linux with Docker Engine the installer also keeps
all state in `/var/lib/tandesk`; under Docker Desktop the database is in the Docker volume
`tandesk_tandesk-data`.

To install from a clone instead of GitHub: `TANDESK_RAW=file://$PWD sh scripts/install.sh`.

**On a server** (a VPS or home server with a domain): the same installer behind a reverse proxy
for HTTPS. [docs/DEPLOY.md](docs/DEPLOY.md) has the steps, gVisor, backups and upgrades, and
Coolify as an option.

**From source:** both images build from this repository, the control plane from `Dockerfile` (build
context: the repository root) and the desktop from `desktop/Dockerfile` (build context: `desktop/`).
[`.github/workflows/images.yml`](.github/workflows/images.yml) builds the prebuilt images the same way.

```bash
git clone https://github.com/jindraregal/tandesk && cd tandesk
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build
```

This builds the control plane and starts it on `http://localhost:8080`; the admin password is printed
once in its log (or set `ADMIN_PASSWORD` in `.env`, as in `.env.example`). The first boot builds the
desktop image from `desktop/` through the Docker API (about 5 minutes) unless a prebuilt
`DESKTOP_IMAGE` can be pulled. After that, a new desktop starts in seconds.

## Connect Claude

In the app: **Settings → Connect Claude**. Pick the app (Claude Code, the plugin, claude.ai /
Claude Desktop, any MCP client), name the key, and Tandesk shows the exact setup with the new key
filled in, then confirms when the first connection arrives. **Settings → API keys** lists every key
with when and from where (IP, country, client, user agent) it was last used. Revoking one cuts off
its sessions on the next request.

By hand:

**Claude Code** (`--scope user` adds it to every project, not only the current directory):

```bash
claude mcp add --transport http --scope user tandesk https://tandesk.example.com/mcp \
  --header "Authorization: Bearer $TANDESK_TOKEN"
```

or install the plugin (MCP config + a skill that teaches the workflow):

```bash
claude plugin marketplace add jindraregal/tandesk
claude plugin install tandesk@tandesk
# The plugin reads these when Claude Code starts (put them in your shell profile):
export TANDESK_URL=https://tandesk.example.com   # Tandesk's address, without /mcp
export TANDESK_TOKEN=tdk_…                       # a key from Settings → Connect Claude
```

**claude.ai / Claude Desktop:** Settings → Connectors → *Add custom connector* →
`https://tandesk.example.com/mcp/<token>` (the token in the path, because custom connectors can't
send a static header), so Tandesk must be at a public `https://` address. The server's MCP `instructions` carry the essential rules, so it works well
even without the skill.

## Configuration

Settings go in `.env` next to the compose file (`~/.tandesk/.env` with the installer); apply
them with `docker compose up -d` in that directory.

| Env | Default | |
| --- | --- | --- |
| `PUBLIC_URL` | `http://localhost:8080` | Base for links Claude hands out |
| `ADMIN_PASSWORD` | generated | App sign-in |
| `MCP_TOKENS` | — | Optional `name:token,…` imported once as API keys. Normally you create keys in the app |
| `PROXIES` | — | Seeds egress routes: `name=url;name2=url2` (`http://user:pass@host:port`, `socks5://…`). More routes, and fallback to direct, are managed in the app (Settings → Egress routes) at runtime. Claude only ever sees names |
| `DEFAULT_SIZE` | `medium` | `small` 2 GB/1 CPU · `medium` 4 GB/2 CPU · `large` 8 GB/4 CPU |
| `MAX_VMS` | `10` | |
| `RESOURCE_CPU_PERCENT` / `RESOURCE_MEMORY_PERCENT` | `30` | All desktops together reserve at most this share of the host's CPUs and memory. Each running or sleeping desktop counts at its full size and has hard Docker limits; starting one over budget is refused. CPU may go above 100, as idle desktops use little of it |
| `DESKTOP_RUNTIME` | runc | `runsc` runs desktops under gVisor (see docs/ARCHITECTURE.md for the host setup). Existing desktops move over on their next start or restart |
| `DESKTOP_DISK_GB` | `0` (no cap) | Hard cap on each desktop's `/home`: a sparse ext4 image, loop-mounted on the host. Linux hosts only |
| `DESKTOP_SYSTEM_DISK_GB` | `5` | `install_apps` refuses once a desktop's installed software exceeds this |
| `IDLE_STOP_MINUTES` | `0` (never) | Stop idle desktops; they restart on the next tool call. Desktops with auto-sleep set to never are exempt |
| `AUTO_SLEEP_MINUTES` | `0` (never) | Default idle minutes before a desktop is frozen (sleep). Per desktop: `vm_auto_sleep` or Manage → Auto-sleep. Tool calls, open viewers, file transfers and >1 MB/min traffic or >0.5 CPU keep it awake |
| `DESKTOP_IMAGE` | built locally (installer: `ghcr.io/jindraregal/tandesk/desktop:latest`) | A prebuilt desktop image to pull instead. If the pull fails, Tandesk builds one locally |
| `DESKTOP_IMAGE_REFRESH_HOURS` | `24` (`0` = off) | Automatic patching, every this many hours (also at boot if overdue): rebuilds the desktop image when apt has upgrades in it (re-pulls `DESKTOP_IMAGE`), runs `apt upgrade` inside running desktops, and patches sleeping ones on wake. See docs/ARCHITECTURE.md |
| `DESKTOP_ASLEEP_STOP_DAYS` | `7` (`0` = never) | A desktop asleep this long on an outdated image is stopped, so it moves to the new image on next use |
| `TANDESK_STATE_DIR` (compose) / `DESKTOP_STORAGE_DIR` | `/var/lib/tandesk` | Host directory with all state: `data/` (database, secrets) and every desktop's `/home`. Copy it to another machine to move everything, Chromium logins included. The installer sets it on Linux with Docker Engine; without it the installer's compose keeps `data/` in a Docker volume |
| `VM_NETWORK` | `tandesk-vms` | Docker network of the desktops |
| `VM_NETWORK_SUBNET` / `VM_NETWORK_GATEWAY` | Docker's choice | Fixed subnet (e.g. `10.0.16.0/24`) so host services, such as an upstream proxy, can bind to the gateway. Applied once no desktop is running |
| `ANTHROPIC_API_KEY` | — | Optional. Claude then works out the sign-in steps of sites without built-in ones (Sign-in vault) from a summary of the page with nothing typed in it; without a key, fixed rules do. Requests allow Anthropic's server-side fallback model |
| `SIGNIN_MODEL` | `claude-opus-5-5` | The model for that |

## Security model, briefly

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before exposing it, and [SECURITY.md](SECURITY.md)
for how to report a problem. The short version:

- **Desktops can't reach the control plane.** Everything (shell, files, VNC, DevTools) travels over
  `docker exec` streams, and desktops sit on their own bridge with inter-container traffic off.
- **Claude's shell is a separate, unprivileged user.** It can't read the browser profile, the
  screen or the DevTools port, and its GUI apps get an untrusted X cookie, so they can't log keys
  or capture the screen. There is no sudo: apt goes through `install_apps`, and full root needs your
  approval per desktop.
- **While you drive, Claude's screen and browser tools are paused,** and password fields are
  cleared on hand-back. Chromium never saves passwords.
- **Approvals are yours.** Access to an existing desktop, root and deletion each need a tap in the
  app. API keys are revocable, with every use logged by IP and client.
- **Docker access is filtered.** The control plane reaches Docker only through a filtering socket
  proxy on an internal network.

What it does not do:

- **A desktop is one trust zone.** Claude drives the same screen and browser you sign in on. A
  Claude that sets out to get around the user split (after a prompt injection from a web page, say)
  can use that screen to start programs as the screen's user. Sign in only to accounts you would
  let Claude act on, keep sensitive accounts on a separate desktop, and stop desktops you don't
  need.
- **It is a container, not a VM.** Use `DESKTOP_RUNTIME=runsc` (gVisor) and a dedicated host if the
  work is untrusted. An API key is as powerful as a shell on a desktop: anyone holding one can
  create desktops and run code in them.

## Built on

Debian, TigerVNC, Xfce, Chromium, [noVNC](https://github.com/novnc/noVNC) (MPL-2.0),
[gost](https://github.com/go-gost/gost) (MIT), [Playwright](https://playwright.dev) (Apache-2.0),
the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (MIT),
[dockerode](https://github.com/apocas/dockerode) (Apache-2.0), [web-push](https://github.com/web-push-libs/web-push) (MPL-2.0),
[ws](https://github.com/websockets/ws) (MIT), [tldts](https://github.com/remusao/tldts) (MIT),
[ghost-cursor](https://github.com/Xetera/ghost-cursor) (MIT per its LICENSE file; its package.json says ISC, also permissive) with
[bezier-js](https://github.com/Pomax/bezierjs) (MIT) for the pointer's paths, the
[Anthropic TypeScript SDK](https://github.com/anthropics/anthropic-sdk-typescript) (Apache-2.0). The GPL desktop components run as separate programs
inside the image; Tandesk's own code is Apache-2.0.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The codebase is small on purpose: no build step, no
framework, few dependencies.

## License

[Apache License 2.0](LICENSE). Tandesk was created by Jindra Regal; see [NOTICE](NOTICE).
