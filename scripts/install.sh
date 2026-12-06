#!/bin/sh
# Install Tandesk on this machine (macOS or Linux) with Docker.
#   curl -fsSL https://raw.githubusercontent.com/jindraregal/tandesk/main/scripts/install.sh | sh
# Re-running upgrades to the latest images and keeps your settings and data.
set -eu

DIR="${TANDESK_DIR:-$HOME/.tandesk}"
PORT="${TANDESK_PORT:-8080}"
RAW="${TANDESK_RAW:-https://raw.githubusercontent.com/jindraregal/tandesk/main}"

say() { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || fail "Docker is not installed. Get Docker Desktop (macOS) or Docker Engine (Linux): https://docs.docker.com/get-docker/"
if ! err="$(docker info 2>&1 >/dev/null)"; then
  case "$err" in
    *"permission denied"*) fail "Your user can't use Docker. Run this as root, or join the docker group (sudo usermod -aG docker \$USER), log in again and re-run it." ;;
    *) fail "Docker is installed but not running. Start Docker Desktop, or on Linux: sudo systemctl start docker. Then run this again." ;;
  esac
fi
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is missing. Update Docker Desktop, or on Linux install the docker-compose-plugin package."

mkdir -p "$DIR"
cd "$DIR"

say "Downloading Tandesk into $DIR"
curl -fsSL "$RAW/install/docker-compose.yml" -o docker-compose.yml \
  || fail "Couldn't download the compose file from $RAW. Check the connection, or run scripts/install.sh from a clone with TANDESK_RAW=file://\$PWD."

if [ ! -f .env ]; then
  password="$(head -c 512 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9' | cut -c 1-18)"
  # Docker Engine on Linux: all state in one host directory, easy to back up and move. Docker
  # Desktop runs Docker in a VM that can't mount it, so there the database stays in a volume.
  state=""
  if [ "$(uname -s)" = Linux ]; then
    case "$(docker info --format '{{.OperatingSystem}}' 2>/dev/null)" in
      *"Docker Desktop"*) ;;
      *) state=/var/lib/tandesk ;;
    esac
  fi
  cat > .env <<EOF
# Tandesk settings. After editing: cd "$DIR" && docker compose up -d
# The address Claude and your phone use: your tunnel's or your domain's https:// address.
PUBLIC_URL=http://localhost:$PORT
TANDESK_PORT=$PORT
ADMIN_PASSWORD=$password
# Desktop size for new desktops: small (2 GB), medium (4 GB), large (8 GB). Docker Desktop needs that much memory free.
DEFAULT_SIZE=small
# Stop desktops nobody used for this many minutes (0 = never).
IDLE_STOP_MINUTES=120
# All desktops together may reserve at most this share of Docker's CPUs and memory.
# Docker Desktop's own memory setting (Settings → Resources) is the outer limit; a small desktop needs 2 GB.
# Each running desktop counts at its full size. On a machine of its own, raise these (CPU may go above 100).
RESOURCE_CPU_PERCENT=50
RESOURCE_MEMORY_PERCENT=75
EOF
  if [ -n "$state" ]; then
    printf '%s\n' "# All state: the database, secrets and every desktop's /home. Back up or move this directory." "TANDESK_STATE_DIR=$state" >> .env
  fi
  chmod 600 .env
  new_install=1
else
  new_install=0
fi

if [ "$new_install" = 1 ]; then say "Pulling images (first time: a few minutes)"; else say "Pulling the latest images"; fi
docker compose pull --quiet || say "Couldn't pull every image; Tandesk will build the desktop image locally on first use."
docker compose up -d --remove-orphans

url="http://localhost:$PORT"
printf 'Waiting for Tandesk'
i=0
until curl -fsS "$url/healthz" >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -gt 60 ] && fail " — not answering. See: cd \"$DIR\" && docker compose logs tandesk"
  printf '.'; sleep 2
done
echo

say "Tandesk is running at $url"
if [ "$new_install" = 1 ]; then
  echo "  Sign in with the password in $DIR/.env (ADMIN_PASSWORD)."
fi
cat <<EOF

Next:
  1. Open $url, sign in, and use "Connect Claude" to create a key and get the setup line.
     On a remote server, open it through SSH from your computer: ssh -L $PORT:localhost:$PORT <server>
  2. claude.ai, your phone and other machines need an https:// address: a tunnel to port $PORT
     (Cloudflare Tunnel, Tailscale Funnel) or, on a server with a domain, a reverse proxy
     (https://github.com/jindraregal/tandesk/blob/main/docs/DEPLOY.md). Put that address in
     PUBLIC_URL in $DIR/.env and apply it as below, before you connect them.

Manage, from $DIR:
  docker compose up -d             apply changes to .env
  docker compose logs -f tandesk   follow the logs
  re-run this installer            upgrade; settings and data stay
EOF
