# Running Tandesk on a server

Tandesk runs on any Linux machine with Docker Engine and Compose v2: a VPS, a home server, a spare
PC. It needs nothing else from outside, no account and no relay. The steps below use the same
installer as on a laptop. [Coolify](#coolify) is one more option at the end, not a requirement.

Each desktop takes 1 CPU and 2 GB of memory at the smallest size (`small`), the desktop image about
1.5 GB of disk, the control plane 512 MB of memory.

## 1. Install

On a fresh server, install Docker Engine with Compose first, for example with Docker's script (or
[per distribution](https://docs.docker.com/engine/install/)):

```bash
curl -fsSL https://get.docker.com | sudo sh
```

Then Tandesk:

```bash
curl -fsSL https://raw.githubusercontent.com/jindraregal/tandesk/main/scripts/install.sh | sh
```

The installer writes `~/.tandesk/docker-compose.yml` and `~/.tandesk/.env` (with a generated
`ADMIN_PASSWORD`), pulls the prebuilt images and starts Tandesk on `127.0.0.1:8080`, so it answers
only on the machine itself until you put HTTPS in front of it. All state goes to `/var/lib/tandesk`
([section 4](#4-state-backups-and-moving)). Run it as root or as a user in the `docker` group. Any setting from the README's
configuration table goes into `.env`; apply it with `cd ~/.tandesk && docker compose up -d`.

Until HTTPS is set up, reach the app from your computer through SSH:
`ssh -L 8080:localhost:8080 you@your-server`, then open `http://localhost:8080`.

From a clone instead, building both images from source:

```bash
git clone https://github.com/jindraregal/tandesk && cd tandesk
cp .env.example .env    # PUBLIC_URL, ADMIN_PASSWORD (left empty, a generated one is printed in the logs)
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d --build
```

## 2. HTTPS and a domain

claude.ai, Claude Desktop and the phone app need an `https://` address. Point a DNS name at the
server, open ports 80 and 443 (in your cloud provider's firewall too, if it has one), and put a TLS
reverse proxy in front of port 8080. Tandesk listens on 127.0.0.1 only, so with a firewall such as
ufw the proxy is all that's reachable:

```bash
sudo ufw allow OpenSSH && sudo ufw allow 80,443/tcp && sudo ufw enable
```

If the domain's DNS is on Cloudflare, make the record *DNS only* (grey cloud), or skip the proxy and
use Cloudflare Tunnel (below). Proxied by Cloudflare (orange cloud) into Caddy, Tandesk would see
Cloudflare's addresses instead of your clients' next to API keys and in its sign-in limits.

Caddy gets and renews the certificate by itself. Install it from
[its own repository](https://caddyserver.com/docs/install#debian-ubuntu-raspbian) (a distribution's
`caddy` package, where there is one, is older but works), then:

```bash
sudo tee /etc/caddy/Caddyfile >/dev/null <<'EOF'
tandesk.example.com {
	reverse_proxy 127.0.0.1:8080 {
		# Tandesk takes these as the client's address and country. Only Cloudflare may set them.
		header_up -CF-Connecting-IP
		header_up -CF-IPCountry
	}
}
EOF
sudo systemctl reload caddy
```

Then set `PUBLIC_URL=https://tandesk.example.com` in `~/.tandesk/.env`, run
`cd ~/.tandesk && docker compose up -d`, sign in at that address and connect Claude (README,
"Connect Claude"). On your phone, open the address, sign in, add it to the home screen, then turn
on notifications (iOS needs the home-screen install first).

Any other reverse proxy works if it passes WebSockets (the live view uses them) and sets
`X-Forwarded-For` to the address it sees instead of appending to the one the client sent: Tandesk
takes the first entry as the client's address, shows it next to each API key and limits sign-in
attempts by it. Without a public address or open ports, run a tunnel to `http://localhost:8080`
instead (Cloudflare Tunnel, Tailscale Funnel) and put its `https://` address in `PUBLIC_URL`.

## 3. Harden the host

- **gVisor.** Desktops are containers. Under gVisor a user-space kernel stands between them and the
  host's. Install `runsc` ([gVisor's guide](https://gvisor.dev/docs/user_guide/install/)) and
  register it with Docker with `--net-raw`, which each desktop's firewall needs
  ([ARCHITECTURE.md](ARCHITECTURE.md#gvisor)); the guide's plain `runsc install` leaves it out:

  ```bash
  sudo runsc install -- --net-raw   # adds runsc to /etc/docker/daemon.json, keeps the rest
  sudo systemctl reload docker      # running containers keep running
  ```

  Then set `DESKTOP_RUNTIME=runsc` in `~/.tandesk/.env` and apply it with
  `cd ~/.tandesk && docker compose up -d`. A desktop moves to gVisor when it next starts, so restart
  the running ones (**Restart** in the app).

- **A machine of its own.** An API key can run code in desktops, and the control plane can reach
  Docker. Don't share the host with anything you would mind losing.
- **Limits.** `DESKTOP_DISK_GB` caps each desktop's `/home`. `RESOURCE_CPU_PERCENT` and
  `RESOURCE_MEMORY_PERCENT` cap what all desktops together reserve (the installer sets 50 and 75).
  Each running or sleeping desktop counts at its full size, so on a server with 2 CPUs and 8 GB
  those values fit one small desktop. On a machine of its own, raise them: CPU may go above 100
  (say 200), as idle desktops use little of it, but memory limits are hard, so keep that one
  below 100.

## 4. State, backups and moving

All state is in one host directory, `/var/lib/tandesk` (`TANDESK_STATE_DIR`):

- `data/`: the database (desktops, API keys, approvals, activity) and the secrets;
- `home/<desktop>/`, or `img/<desktop>.img` with `DESKTOP_DISK_GB`: each desktop's `/home`,
  including the Chromium profile and its logins.

For a consistent backup, stop the desktops and copy the directory. To move to another machine, stop
Tandesk and the desktops, copy the directory over, and install there. Each desktop comes back on its
first use, around its copied `/home`, with the packages Claude installed through `install_apps`.
Keep `VM_NETWORK_SUBNET` if something on the host depends on it.

## 5. Upgrades

Re-run the installer (from a clone: `git pull`, then the same `docker compose … up -d --build`). It
pulls the latest images and restarts the control plane; `.env`, the state and running desktops
stay. The desktop image is patched every 24 hours (`DESKTOP_IMAGE_REFRESH_HOURS`), and a desktop on
an outdated image moves to the new one when it next starts.

## Coolify

Tandesk also deploys as a Coolify resource built from the repository:

1. **New resource → Public repository → Docker Compose** build pack, branch `main`, compose file
   `/docker-compose.yml`.
2. **Domain:** set the `tandesk` service's domain, e.g. `https://tandesk.example.com`. The compose
   declares `SERVICE_FQDN_TANDESK_8080`, so Coolify's proxy routes it to port 8080 with a Let's
   Encrypt certificate and fills in `PUBLIC_URL`.
3. **Environment:** `ADMIN_PASSWORD` (generate one with `openssl rand -base64 18 | tr '+/' '-_'`;
   left unset, the first boot prints one in the logs), plus any setting from the README's table.
4. **Deploy.** The first boot builds the desktop image through the Docker API (about 5 minutes);
   `/healthz` reports `image: building|ready`.

Coolify doesn't manage the desktops (containers named `tandesk-<name>`), so redeploying Tandesk
leaves them running. Its Docker cleanup may delete the desktop image while no desktop exists;
Tandesk builds it again on the next `vm_create`. State, backups and upgrades work as above.
