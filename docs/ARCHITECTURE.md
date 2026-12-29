# Architecture

## Pieces

| Piece | Where | Job |
| --- | --- | --- |
| Control plane | `server/src` (Node 24, TypeScript run directly, no build) | MCP endpoint, PWA API, Docker orchestration, approvals, push |
| Desktop image | `desktop/` | Debian + Xvnc + Xfce + Chromium + gost, run by supervisord |
| PWA | `ui/` (vanilla JS, no build) | Watch, take over, approve, files, notifications |
| Plugin + skill | `plugin/` | Claude Code MCP config + workflow skill |

`server/src`:

- `main.ts`: wiring.
- `config.ts`: env plus generated secrets (`/data/secrets.json`).
- `tokens.ts`: API keys and where they were used.
- `db.ts`: SQLite (`node:sqlite`) holding desktops, keys, approvals, handoffs, events and push subscriptions.
- `docker.ts`: images, containers, exec, byte bridges, files.
- `core.ts`: the rules (access, approvals, handoffs, who drives, housekeeping).
- `mcp.ts`: the 26 tools and the server instructions.
- `browser.ts`: Playwright over CDP through an exec bridge.
- `desktop.ts`: scrot and xdotool.
- `http.ts`: routes, cookies, security headers, the VNC WebSocket and signed file links.
- `push.ts`: Web Push (VAPID).
- `patching.ts`, `patching-rules.ts`: keeping desktops patched (see Patching).

## How a desktop is reached

The obvious design puts desktops and the control plane on one Docker network and talks HTTP/VNC/CDP
over it. Tandesk doesn't. Every byte goes through the Docker API instead:

- **Shell and files.** `docker exec` (files are streamed through `cat`, as the right user).
- **VNC.** Xvnc listens on `127.0.0.1:5900` inside the desktop. For each viewer the server runs
  `docker exec socat - TCP:127.0.0.1:5900` and splices it onto the browser's WebSocket.
- **Chromium DevTools.** Chromium listens on `127.0.0.1:9222` (Chrome 136+ insists on loopback anyway).
  The server opens a local TCP listener per desktop. Every connection to it becomes another exec
  `socat` bridge, and Playwright `connectOverCDP`s to that listener.

This buys three things:

1. A desktop, which runs model-controlled code, has no route to the control plane or its Docker socket.
2. Desktops run on their own bridge (`tandesk-vms`, ICC off). They reach the internet but not each
   other or the compose stack.
3. The control plane never joins extra networks, which avoids Traefik's "random network" bug on
   multi-network containers in Coolify.

## Access model

- **API keys** (`tdk_…`) authenticate MCP clients. They are created in the app, stored as sha256,
  and checked on every request, so a revoke is immediate and also closes that key's sessions. Each use
  records IP (`cf-connecting-ip`), country, MCP client name/version and user agent per machine.

- **Create.** `vm_create` needs only a valid MCP token. It returns a per-desktop **key** (`tdd_…`). Only
  its sha256 is stored.
- **Use.** Each desktop-scoped tool needs the key: either passed once per MCP session, or remembered
  from `vm_create` / an approval in the same session. Keys survive server restarts and new
  conversations, so Claude can write one into its notes and come back.
- **Share.** `vm_request_access` creates a pending approval and sends a push. Approving it in the app
  mints a new key, which the requester collects exactly once by polling. Parallel sessions on one
  desktop each hold their own key, and the activity log shows which session did what.
- **Delete.** Always an approval, even for the creator. Deleting revokes the desktop's keys, lets its
  open requests lapse, withdraws approved keys nobody collected and cancels its handoffs.
- **Names are reused, rights are not.** A new desktop with a deleted one's name starts clean: the old
  home is removed first (creation fails if it can't be), a request made before the new desktop existed
  can't be approved for it, and file links name the desktop they were made for by its creation time.
- **Driving.** `vms.controller` is `agent` or `human`. While a human drives, every screen and
  browser tool (screenshots and snapshots included) refuses with a message telling Claude to wait.
  Shell and file tools keep working. A takeover with no open viewer hands itself back after 15 minutes.
- **The owner.** One password (`ADMIN_PASSWORD`) signs the app in. The session cookie is signed,
  HttpOnly, valid 30 days and tied to the password: change the password and every browser is
  signed out. Wrong passwords are limited to 10 per address and 200 overall per 15 minutes; the
  address comes from proxy headers (`cf-connecting-ip`, `x-forwarded-for`), so behind no proxy only
  the overall limit holds. State-changing API calls need a custom header, which a cross-site form
  can't send.
- **Signed tokens.** Session cookies, handoff cookies and file links are HMAC-signed with one
  server key. Each carries its type and is only accepted as that type, so a file link (which
  Claude holds) is never a session.

## Handoffs (captcha, login, 2FA)

`request_human` mints a 32-byte random token (sha256 stored) and returns
`PUBLIC_URL/h/<token>`. The link:

- is valid for 30 minutes until first use;
- is **redeemed atomically on first click** (`UPDATE … WHERE redeemed_at IS NULL`), which sets a
  2-hour cookie scoped to that one handoff and desktop;
- gives that browser the live view of that one desktop with input, plus a **Done** button and an
  optional note for Claude. The live view is closed by the server when the handoff ends.

Only the owner, from the app's list, can **dismiss** a request without doing it: the link stops
working, a desktop a human had goes back to Claude, and `wait_for_human` returns `dismissed`.

The push notification never carries the token. It deep-links into the signed-in app
(`/#/vm/<name>?handoff=<id>`), and has **Continue** (done) and **Cancel** (dismiss) buttons that
the service worker posts with the app's own cookie; without one it opens the app instead.

The request itself never expires, only its link: Claude's task stays paused in `wait_for_human`
until the owner presses Continue, Done or Cancel.

Known trade-offs: the model sees the link it shows you. A model that opened it itself would burn the
single use, and you'd see "already used". So would a chat app that fetches links to preview them.
That is acceptable for a personal tool. The safe path is the push.

## Sign-in vault

Passwords for sites a desktop needs (Google, Instagram, Lidl, or any other https sign-in page) can
be kept in the app, so a login is one tap instead of typing, in a handoff or a takeover.

- **Device keys.** Each browser that should open passwords sets itself up on the app's Sign-ins
  page (`#/vault`). It makes two P-256 key pairs with WebCrypto as **non-extractable** (ECDH to open, ECDSA to
  sign approvals) and stores them in IndexedDB. Only the public halves reach the server
  (`vault_devices`). The first device is trusted at once. Every later one stays *pending* until an
  approved device approves it: that device signs the new device's public keys with its ECDSA key
  (the server checks the signature) and re-seals every entry for it. Both show a short fingerprint
  of the new device's keys to compare. Knowing the app password is therefore not enough to add a
  device that can read passwords.
- **Sealing.** `ui/vault-crypto.js` seals `{username, password}` separately for each approved
  device: an ephemeral ECDH key, HKDF-SHA-256, AES-GCM. The entry's id, platform, sign-in address
  and the device id are the additional data, so a box copied onto another entry (one that signs
  in somewhere else) no longer opens. The server stores only these boxes (`vault_sealed`) and
  refuses an entry that is not sealed for exactly the approved devices.
- **Import.** The Sign-ins page takes a password export (Chrome's CSV, or another with url,
  username and password columns) and reads it in the browser: `ui/vault-import.js` parses it and
  seals each sign-in for every approved device before anything is sent. Per sign-in the server gets
  what a hand-made entry has: the address (scheme, host and path; user info, query and fragment
  are dropped, as they can carry e-mail addresses and tokens), a name made from the host, and the
  boxes. Nothing else from the file, notes included. Rows a desktop can't use (Android apps, http,
  local network addresses, no password) are left out and listed. Sign-ins are saved in batches of
  at most 200 (`/api/vault/entries/batch`, each all or none), up to 5000 in the vault. Afterwards
  the app asks to delete the exported file, which holds every password in plain text.
- **Listing and tidying.** The server can't read usernames, so the app opens this device's boxes
  to show, search and compare them (`GET /api/vault/sealed?device=`, owner only, still
  ciphertext). Duplicates are sign-ins with the same username on the same site. Passwords are
  compared on the page, as SHA-256 with a salt drawn for each page load, and never sent. Bulk
  delete, and an edit that moves a sign-in to another address (a new entry, the old one deleted),
  use the same batch endpoint.
- **Signing in.** While the owner drives a desktop, in an open handoff or after taking it over in
  the app, the app lists the accounts, each with a **Sign in** button. The
  tap opens the box on the device and posts the plaintext once to `/api/handoffs/<id>/signin`, or
  in a takeover to `/api/vms/<name>/signin` (owner only: a handoff link doesn't reach it).
  `signin.ts` types it into the desktop's Chromium over CDP and keeps it in memory only: never in
  the database, the activity log, errors or the model's view.
  It is typed only over https, on the platform's own hosts (`vault.ts` `PLATFORMS`) or, for any
  other site, on the saved address's site: its registrable domain by the Public Suffix List
  (`tldts`), so the `www.` and `login.` hosts of one bank count, while another `github.io` page
  or another IP address doesn't. The owner's current tab is reused only when it shows the sign-in
  page itself (a built-in platform's login host; for another site, the saved address's host and
  path), reloaded so no script put there earlier still runs. A saved address that is a page for
  setting or resetting a password, registering or confirming something is not a sign-in page:
  password managers keep the page a password was last saved on, often a password change with a
  one-time token, so the sign-in starts on that host's front page instead (`startPage`). Any other page, a bank's payment form
  say, is left alone: the sign-in page opens in a new tab and is read once it has loaded. Username
  and password are typed at most once each; the password is dropped if the site hasn't asked for
  it within 90 seconds. Right before typing, the server checks again that the owner still drives
  (the handoff is live, or the desktop still taken over) and that the focused field is the one
  meant; afterwards, that the text landed there and only there. If the page moved it, Tandesk
  clears it from every field and stops.
- **Offered by the open page.** The panel shows the sign-ins saved for the site in the desktop's
  visible tab (same registrable domain, so `www.`, other subdomains and any path of it count),
  those for that very host first, one button per account. Another domain of the same company (a
  `.com` login for a `.cz` shop) is another site: the owner picks it from the others. While nothing
  runs it follows the desktop every few seconds, so opening a bank's sign-in page brings up its
  buttons. Following only looks: it never starts Chromium or brings a tab forward, and it stops
  when the handoff or the takeover ends. It returns those sign-ins only, so the handoff link (which
  the model sees) tells nothing about the rest of the vault. The owner, signed in to the app, also
  gets how many others there are and can unfold them, listed from the vault.
- **Filling a field by hand.** For a page the steps don't fit, the panel under the live view lists the
  same sign-ins (and, for the owner, finds others in the vault); tapping an account's name shows
  **Username**, **Password** and **All + Enter**. The owner taps the field in the live view first; with nothing tapped, the
  page's password field is meant. The device opens the box and posts only what is filled, once, to
  `/api/handoffs/<id>/fill` or `/api/vms/<name>/fill` (owner only); `fill.ts` types it over CDP where the
  cursor is, never with the desktop's own keyboard tool (`xdotool`), whose arguments any process on the
  desktop can read. A username goes into the text field with the cursor (or the one before the password
  field), a password only into a password field, and **All + Enter** presses Enter after whatever it
  filled (on a first step that asks only for the name, after the name). Only over https, on the sign-in's
  own site as above; on another host nothing is typed until the owner confirms that host on the device,
  for that one fill. As in a sign-in, Claude's screen and browser tools wait meanwhile, the server checks
  right before typing that the owner still drives and the field still has the cursor, and afterwards that
  the text landed there, else it clears it from every field. Password fields are emptied when the desktop
  is handed back.
- **Capturing a sign-in.** Instead of entering a site in Manage, the owner taps **Capture sign-in**
  in the panel (a handoff or a takeover), signs in in the live view as usual and taps **Save
  sign-in**, or just Done / hands back (a capture still running is saved then). `capture.ts` watches
  the desktop's Chromium over CDP for that time only: a listener in an isolated world of each page
  and frame (`Page.createIsolatedWorld`, `addScriptToEvaluateOnNewDocument` with a world name, and
  a binding with a random name bound to that world's execution context), so the page's own scripts
  can neither see it nor report to it. On a click, Enter or a form's submit it reports the form's
  username and password with locators of the fields (no value in them). The last password typed
  over https into a sign-in form (not a new-password or registration form) wins, with the username
  typed before it on the same registrable domain; the page where the username was typed becomes the
  entry's address (a built-in platform's host makes a platform entry). A code field (one-time-code,
  OTP words) only marks that the site asks for a code; its value is never reported or kept. The
  plaintext exists only in server memory until Save: `seal.ts` seals it at once for every approved
  device, exactly as the browser does (same boxes, tested against `ui/vault-crypto.js`), then it is
  wiped; it never reaches the database, the activity log (only the site's name), errors or the
  model, whose screen and browser tools are refused while the owner drives. The fields and buttons
  become the site's learned steps (`signin_recipes`, source `captured`) unless steps there already
  signed in. The owner, signed in to the app, replaces a sign-in saved before for the same account
  on the same site; whoever holds only the handoff link adds one. A capture ends unsaved after 15
  minutes, on Cancel, or when the desktop goes back to Claude without Done.
- **Offered when Claude asks.** `request_human` looks up the vault's sign-ins for the site open in
  the desktop (names only) and puts the first in the notification and in its answer
  (`saved_signin`), so the user restores the session with one tap in the handoff.
- **Learned steps for other sites.** Built-in platforms have fixed steps. For any other site,
  `autologin.ts` works the steps out from the page and keeps them per site (`signin_recipes`):
  which fields and buttons, as CSS locators, never a value. Later attempts replay them without
  planning. If a step is missing (the page changed), that is counted and the steps are worked out
  again. The Sign-ins page lists them; each site's can be forgotten.
  - *The planner* is Claude when `ANTHROPIC_API_KEY` is set (`SIGNIN_MODEL`, at most 6 calls per
    attempt to the Anthropic API), otherwise fixed rules, which also take over when a call fails or
    is declined. It gets a summary of the page: the visible inputs, buttons and links (kind, type,
    id, name, autocomplete, label, short text, link host), headings, alerts, and the address
    without query or fragment. Nothing typed is in it: `pageOp` never reads an input's value (a
    test checks its source), and the password, the username and its parts (an address's local part
    and its words), e-mail addresses and runs of 4+ digits are replaced before the summary leaves
    the server, with locators holding any of them dropped. Claude answers with element numbers from
    the summary.
  - *What a plan can do* is checked by the server, whoever made it: the username goes only into a
    text input and the password only into a password input, each once. Never into a password input
    for a new password or its confirmation (`fresh` in `pageOp`): one named or labelled so, or
    marked `autocomplete="new-password"` beside another password input or under a heading that sets
    a password. A lone sign-in field with that mark (some sites use it to keep autofill away) stays
    usable. The rules leave the rest of such a form alone too, so a registration next to a sign-in
    is not filled in, and a page that asks for nothing but a new password ends the attempt for the
    owner to finish. Clicks hit only buttons and links on the same site, at most 8: a sign-in or
    continue button (`signInButton`), a banner's own close or reject button, a notice's OK. Never a
    password reset, sign-in help, registration, sign-out, cancel, payment, order, transfer, deletion
    or another provider's sign-in (`refused`). Cookie banners are closed by rejecting optional
    cookies where the banner offers it.
  - *Done* is judged carefully. After the details are sent, a code or app-approval prompt is passed
    on to the owner and waited for. Success needs evidence: a new page with no password field and
    no such prompt that offers a way to sign out, in three checks in a row. An error the site shows
    after sending, a page that asks for a new password, or a password field still there 15 seconds
    after sending fails the attempt, and the password is not typed again. Anything less clear (a
    form that only goes away, a page that stays ambiguous) ends it as *submitted*: the owner checks
    the live view and keeps the desktop.
    Kept steps count as working (`last_ok_at`) only after a confirmed sign-in.
- **The model is out.** While a sign-in runs, the desktop's screen is held: every screen and
  browser tool refuses, on top of the takeover lock. Handing the desktop back (Done, Hand back to
  Claude, or any other way) stops a running sign-in before its next step. *Cancel* next to its step
  (the owner, or whoever holds that handoff) stops it at once, as the time limit does: the DevTools
  connection is dropped and the password cleared.
- **2FA and captchas** stay with the owner in the live view. The sign-in only watches for success:
  a cookie (Instagram `sessionid`), the tab leaving the sign-in hosts (Google, Lidl), or, for
  other sites, as described under learned steps. Success ends a handoff with a note for Claude;
  after a takeover the owner keeps driving. After 5 minutes it stops watching; the owner keeps the
  desktop. A learned sign-in gives each browser call 15 seconds, and any attempt still running a
  minute past its 5 minutes is cut off together with the DevTools connection, so a call left
  hanging can't type later. Closing the tab ends it.
- **History.** `signins` keeps each attempt (when, desktop, entry, outcome, last step), never a
  value. Each entry can be turned off; at most 3 attempts per handoff, and outside one 3 per site
  in 15 minutes.
- **The usual account.** `accounts.ts` counts which account each service is used with: the
  service (a registrable domain; on Google's sign-in pages the site the OAuth flow returns to, from
  `redirect_uri`, `continue` or `origin`), an HMAC-SHA-256 of the account's identity keyed with
  the signing key, the vault entry it went through, uses and last use (`account_uses`,
  `account_entries`). Never a username in the clear, never a password. A use is a vault sign-in
  that succeeded, or a pick in Google's account chooser, seen by a click listener Tandesk adds to
  accounts.google.com pages while it is connected over CDP, whoever clicked (the owner, Claude or
  Tandesk). A report is believed only from a page then on accounts.google.com or on the site it
  names, so another site can count picks only for itself. The panel offers a site's sign-ins in
  that order among equals. Before `request_human` asks the owner, if the visible tab is Google's
  chooser and lists the account used for that service at least 3 times and in 3/4 of its uses,
  Tandesk clicks it (only while Claude drives) and watches for 15 seconds. If the tab leaves
  Google's host, the model gets `signed_in` and nobody is asked. If Google asks for a password, a
  code or a captcha, or the tab stays, the owner is asked as before, with what was tried in the
  notification. Nothing is typed. `usual_account: false` skips the try. Limits: a pick counts
  whether or not the sign-in then succeeds, and picks while Tandesk isn't connected to the
  desktop's browser aren't seen.

## Residential proxies

Every desktop runs gost on `127.0.0.1:3128`. Chromium (`--proxy-server`), shells (`http_proxy`
in `/etc/profile.d`) and apt use it. `vm_set_proxy` rewrites the upstream and restarts gost only,
so open tabs survive. Upstreams ("egress routes") live in the database: `PROXIES` seeds them, and
the owner adds or changes them in Settings at runtime; desktops using a changed route switch
immediately. The model only sees their names. A route can fall back to direct: gost marks a failed
upstream down for a minute and retries the same request directly, so a desktop keeps its internet
(with the server's IP) while, say, a home proxy is offline. The firewall stays strict either way:
the direct leg is gost's own.

A desktop can be **strict** (`vm_set_proxy strict`, Manage → "Only through the proxy"; the default
for one created with a proxy): its gost never gets the route's fallback, so while the proxy is down
nothing leaves. Every start, restart and wake writes the route again and then asks an IP echo
(`api.ipify.org`) through the desktop's own proxy which address it leaves from; a strict desktop
is asked again every five minutes. Leaving from the server's own public IP (the control plane asks
the same echo) means the proxy was bypassed: on a strict desktop gost is stopped, so with the
firewall nothing leaves, the owner gets a push and the activity log says why. The next check sets
the route again and lifts the block once the IP is right. A strict desktop whose proxy does not
answer is offline, and that is notified too. Without strict, going direct is only logged.

Limits:

- With no proxy set, apps that ignore proxy settings go direct. With one set, the firewall lets
  only gost leave, so they fail instead. If IPv6 is up in the desktop and can't be filtered, the
  switch to a proxy is refused.
- Someone with a root shell in the desktop can read the upstream credentials.
- The check only knows the server's own IP. An upstream that itself leaves from another data
  center passes, and between checks (five minutes, or a start or wake) a fault can go unseen;
  strict closes the fallback, the usual way out past the proxy, for good.

`vm_look` (or Manage in the app) sets a desktop's time zone, browser language and screen size, so
a browser behind a home proxy reports the zone and language that go with its IP. They are ordinary
settings, put in the container's environment when it is made (a change rebuilds it around the kept
/home); nothing masks the operating system, the GPU, fonts or the user agent.

`vm_mouse` (or Manage) sets how Claude's pointer reaches what it clicks: with smooth on (the
default) it walks a ghost-cursor path from where it is, with that library's own options and defaults
(overshoot, a random spot in the target, Fitts-law speed, pause after a click). The desktop's real
X pointer moves (xdotool), so a person watching sees it; browser clicks still go through Playwright,
at the spot the pointer reached. It changes timing and paths only: no captcha solving, no fingerprint
masking.

## Resource limits

- **CPU and memory.** Each desktop has hard Docker limits for its size (small 1 CPU / 2 GB, medium 2 / 4,
  large 4 / 8) and no swap. The control plane refuses to create or start a desktop when running
  desktops would reserve more than `RESOURCE_CPU_PERCENT` / `RESOURCE_MEMORY_PERCENT` (default 30%)
  of the host, so the sum of limits never exceeds the cap. Desktops have no restart policy: after a
  host reboot they start one at a time on first use, through the same check. `vm_resize` (or Size
  under Manage) changes the limits of the existing container in place; growing a running or sleeping
  desktop goes through the same check. Under gVisor the desktop sees the new memory after a restart.
- **Disk.** With `DESKTOP_DISK_GB`, `/home` is a sparse ext4 image under `DESKTOP_STORAGE_DIR`
  (`/var/lib/tandesk`), loop-mounted on the host by a short-lived privileged helper. Docker's local
  volume driver can't loop-mount. A full disk fails writes inside that desktop only. The empty
  mountpoint is immutable, so nothing reaches the host disk if the image isn't mounted.
  `install_apps` refuses once the container's writable layer exceeds `DESKTOP_SYSTEM_DISK_GB`.
- **The control plane's memory.** Nothing a desktop sends is held whole in memory: uploads stream
  into the desktop (up to 1 GB, under a temporary name until complete), downloads stream out,
  `exec` keeps the last 16 MB of each output stream, and `file_read` reads at most 8 MB.

## Patching

Desktops would otherwise freeze at the packages of their first build (the image tag is a hash of
`desktop/`, so an existing tag is never rebuilt, and nothing upgrades apt inside a running desktop).
`server/src/patching.ts` fixes that with one job, every `DESKTOP_IMAGE_REFRESH_HOURS` (default 24;
first run 90 s after boot when overdue; `0` turns it off). It does one thing at a time and never
holds up a tool call.

- **Image.** A throwaway container from the current image runs `apt-get update && apt-get -s upgrade`.
  Only if there is something to upgrade is the image rebuilt under the same tag with pull and no
  cache (with `DESKTOP_IMAGE` it is re-pulled instead). The tag moves only when the build succeeds,
  so a failed build keeps the old image; it is retried after an hour. The pin container
  `tandesk-image-keep` follows the image *id*, not the tag name.
- **Stopped desktops** are not touched. `docker.outdated()` also reports a container whose image id
  differs from the current tag's, so the next start recreates it around the kept `/home`, proxy and
  recorded packages (the same path as a changed runtime). A missing or still-building image is no
  reason: the desktop starts on what it has.
- **Running desktops** get `apt-get upgrade` in place as root (non-interactive, existing config
  kept, niced, 25 min timeout, apt caches cleared). It is skipped while a tool call is in flight,
  a human has taken over or a viewer is open (retried on the next run), and
  when the desktop's system layer already exceeds `DESKTOP_SYSTEM_DISK_GB`. If Chromium was
  upgraded it is restarted (clean quit, so cookies and tabs are saved; the policy restores the tabs)
  only once the desktop has been quiet for 5 minutes and nobody is driving or watching, and only if
  it was open. An open handoff delays that restart for up to 24 hours, not the upgrade itself. A
  Chromium that started before its binary changed on disk counts as outdated and is restarted too.
- **Sleeping desktops** are patched in the background 30 s after they wake. One that has slept for
  more than `DESKTOP_ASLEEP_STOP_DAYS` (default 7) on an outdated image is stopped (after a clean
  Chromium quit), so it moves to the new image on its next use.
- **Where to look.** Per-desktop events (`patched`, `patch skipped`, `patch failed`,
  `chromium restarted`, `stopped`, and `recreated ... image <old> → <new>` on the next start) and,
  for the image, the pseudo-desktop `_image` (`checked`, `refreshed`, `refresh failed`) at
  `GET /vms/_image/events`. Failures also go to the server log as `[patching] ...`.

Not covered: things the Dockerfile downloads outside apt (gost), and software a human or Claude
installed from other sources (pip, npm, AppImage).

## gVisor

With `DESKTOP_RUNTIME=runsc` desktops run under gVisor: a user-space kernel between the desktop and
the host's, so an escape needs a gVisor bug and then a host bug. Host setup: install `runsc` and
register it with Docker with iptables support (`sudo runsc install -- --net-raw` writes this entry),
then reload dockerd (`kill -HUP`, running containers keep running):

```json
"runtimes": { "runsc": { "path": "/usr/bin/runsc", "runtimeArgs": ["--net-raw"] } }
```

Inside, the firewall uses `iptables-legacy` (gVisor has no nftables), and since Docker's embedded
DNS isn't reachable from gVisor's netstack, the desktop falls back to public resolvers (1.1.1.1, 8.8.8.8).
The firewall drops what it blocks instead of rejecting it: under gVisor a process whose connection
is rejected hangs unkillably, and the desktop can then no longer be paused. The control plane
writes the current firewall script into every desktop on its first use after a server start, so
desktops from older images get this too.
A desktop moves to a new runtime when it next starts or restarts: its container is rebuilt around
the same `/home`.

## State and portability

All state is files in one host directory (`TANDESK_STATE_DIR`, default `/var/lib/tandesk`). The
installer sets it on Linux with Docker Engine; under Docker Desktop, whose VM can't mount that host
path, it keeps `data/` in the Docker volume `tandesk_tandesk-data` instead.

- `data/`: SQLite (desktops, keys, approvals, events), `secrets.json` (signing key, VAPID keys).
- `img/<vm>.img` (quota disk, with `DESKTOP_DISK_GB`) or `home/<vm>/` (plain directory): the
  desktop's `/home`. Claude's files, the desk's Xfce settings and the Chromium profile live there.
  Chromium uses `--password-store=basic`, so its cookies don't depend on a host keyring and logins
  keep working on another machine.

A container is disposable. When a desktop has none (host cleanup, a new machine), its first use
recreates it around the same `/home`, re-applies its proxy and reinstalls the apt packages recorded
from `install_apps`. Lost on the way: other changes to the system (anything installed with a root
shell outside `install_apps`) and the in-memory state of a sleeping desktop.

Power is explicit. The owner's live view never starts or wakes a desktop: it shows Start/Wake. Tool
calls and handoff links start it, because then Claude or the human needs it.

## Keeping what you type away from Claude

A desktop has two Linux users:

| | `desk` (uid 1001) | `tandesk` (uid 1000) |
| --- | --- | --- |
| Who | The screen: Xvnc, Xfce, Chromium | Claude's shell (`exec`, file tools) |
| Home | `/home/desk`, mode 700: Chromium profile, cookies | `/home/tandesk`, with `~/Shared` (group `shared`) |
| Screen and DevTools ports | Allowed | Blocked by iptables (owner match on 5900 and 9222), and a listener of its own there can't answer. Both listen on IPv4 loopback only |
| X display | Trusted cookie | **Untrusted** cookie: its GUI apps draw windows, but the X SECURITY extension denies screen capture and input devices, so no keylogging |
| Root | — | None. No sudo. `install_apps` runs apt as root for it. `as_root` and file access anywhere need the owner to turn **root** on for that desktop (app toggle, or a `vm_request_root` approval) |

The control plane drives the screen (screenshots, xdotool, VNC, CDP) as `desk` through
`docker exec`. Claude's tools never get that user. Other protections:

- **Takeover lock.** While a human drives, every screen and browser tool refuses, including
  screenshots and snapshots, so Claude never sees what is typed. On hand-back, password fields left
  on any page are emptied.
- **Uploads without file dialogs.** `browser_upload` reads each file with Claude's permissions, copies
  it to a folder only the screen user can open, and sets the copies on the page's file input over CDP
  (intercepting the chooser when a button opens it). So the browser can't be used to smuggle out the
  screen user's files, also not by swapping a path for a link after a check. Copies older than a day
  go at the next upload. Chromium policy also blocks `file:///home/desk`. Claude's home is readable
  (not writable) for the screen user, so file pickers work.
- **Nobody stands in for the screen or the proxy.** Claude's shell can't connect to the screen and
  DevTools ports, but could listen on one of them, or on the proxy's 3128, while Xvnc, Chromium or
  gost is down (a restart, a proxy change). The firewall drops what Claude's user sends from these
  three ports, so no connection to such a listener opens: not the control plane's, not Chromium's to
  its proxy. Each bridge the control plane opens also checks first that no listening socket on that
  port belongs to Claude's user, and refuses if one does; where the kernel doesn't show socket owners
  in `/proc/net/tcp`, that check lets the connection through and the firewall alone holds. A port
  taken this way keeps its program from coming back until the desktop restarts.
- **Key presses stay key presses.** Key combos for `desktop_action` must be key names joined by `+`.
  xdotool would run a later argument such as `exec` or `type` as a command of its own.
- **No saved passwords.** Chromium policy turns off the password manager and autofill. Downloads go
  to `~/Shared/Downloads`, so Claude can work with downloaded files.
- **Proxy credentials.** The upstream lives in a root-only gost config, never on a command line
  where `ps` would show it.
- **Strict egress with a proxy.** When a proxy is set, iptables lets only gost leave the box. Apps
  that ignore proxy settings fail instead of leaking the real IP.
- **Screenshots.** The control plane's screenshots are written in the screen user's home, not in
  `/tmp`, so Claude's shell can't read the last one or redirect the next.
- **A firewall that failed says so.** If the desktop's firewall did not come up at boot, the
  desktop's activity log gets a `firewall failed` entry.
- **No new privileges.** Desktops run with `no-new-privileges`: a setuid binary, whether shipped,
  installed with `install_apps` or buggy, can't give Claude's user more rights.
- **Docker socket.** The control plane talks to a filtering socket proxy (tecnativa) on an internal
  network. Swarm, secrets, plugins, system and auth endpoints are denied, and the raw socket is
  mounted read-only into the proxy alone. Desktops get `CAP_NET_ADMIN`, used only by their own root
  at boot for the firewall. `DESKTOP_RUNTIME=runsc` runs desktops under gVisor if the host has it.
- **The web app.** Every response carries a Content-Security-Policy that allows only the app's own
  files (no inline script), so text from Claude that reached a page unescaped could not run. It
  also sends `Referrer-Policy: no-referrer`, because handoff links, file links and `/mcp/<key>`
  URLs carry their secret in the path. Push subscriptions must be https URLs, since the server sends
  requests to them.

What remains:

- **The screen user's desktop is Claude's to drive.** The two users keep Claude's *shell* away from
  the browser profile and the screen. They do not stop a Claude that drives the screen itself:
  `desktop_action` types and clicks as the screen user, and that user's desktop has a terminal
  (Ctrl+Alt+T), a file manager, launchers, file dialogs and Chromium's DevTools. Through them it
  can run programs as the screen user, read the browser profile (cookies included), or leave a
  helper running that watches the screen while you drive. A cooperative Claude has no reason to;
  one steered by a prompt injection could. So treat a desktop as one trust zone: sign in only to
  accounts you would let Claude act on, and keep sensitive accounts on their own desktop. Closing
  this for real means a screen session that can launch nothing (a window manager and a locked-down
  Chromium only), which changes the product and is not done.
- **Session riding.** Claude can act as you on sites where you're logged in, because that is the
  point. `browser_eval` can read what page JavaScript can read: non-HttpOnly cookies and
  localStorage. Use a separate desktop for sensitive accounts.
- **Vault passwords pass through the server.** To type a password into the desktop, the server
  holds it in memory for seconds, as it does for what you type in the live view. Someone in control
  of the server (or of the app's JavaScript it serves) at that moment gets the password you open
  then, and any export you import then; the stored boxes stay closed to them. A desktop already
  turned against you (see the first point) can read a password typed into it, from the vault or by
  hand. Lose every device with a key and the passwords must be saved again.
- **Root mode.** Turning root on gives Claude everything above, including the profile. The app says so.
- **Control-plane compromise.** The socket proxy still allows creating containers, so a compromised
  control plane can reach the host. Keep API keys secret, revoke unused ones, and prefer a dedicated host.
- **API keys are powerful.** Any API key can create desktops and run code in them, and sees the
  names of all desktops. `/mcp/<key>` puts the key in a URL, where proxies may log it; use the
  header form where the client allows it.
- **Handoff links.** The model sees the link it shows you. Opening it itself gains nothing: it only
  hands control to a "human" and burns the link.
- **Chromium runs with `--no-sandbox`.** The container (and the `desk` user boundary) is the sandbox.
- **Persistence.** `/home` outlives the container. Packages installed with apt live in the
  container layer: they survive stop and start, and are reinstalled when the container is rebuilt
  if they came from `install_apps`.
