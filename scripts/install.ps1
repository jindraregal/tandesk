# Install Tandesk on Windows with Docker Desktop (Linux containers, the default).
#   irm https://raw.githubusercontent.com/jindraregal/tandesk/main/scripts/install.ps1 | iex
# Re-running upgrades to the latest images and keeps your settings and data.
$ErrorActionPreference = "Stop"

$Dir  = if ($env:TANDESK_DIR)  { $env:TANDESK_DIR }  else { Join-Path $HOME ".tandesk" }
$Port = if ($env:TANDESK_PORT) { $env:TANDESK_PORT } else { "8080" }
$Raw  = if ($env:TANDESK_RAW)  { $env:TANDESK_RAW }  else { "https://raw.githubusercontent.com/jindraregal/tandesk/main" }

function Fail($msg) { Write-Host $msg -ForegroundColor Red; exit 1 }

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Fail "Docker is not installed. Get Docker Desktop: https://www.docker.com/products/docker-desktop/" }
docker info *> $null; if ($LASTEXITCODE -ne 0) { Fail "Docker is installed but not running. Start Docker Desktop and run this again." }
docker compose version *> $null; if ($LASTEXITCODE -ne 0) { Fail "Docker Compose v2 is missing. Update Docker Desktop." }

New-Item -ItemType Directory -Force -Path $Dir | Out-Null
Set-Location $Dir

Write-Host "Downloading Tandesk into $Dir"
Invoke-WebRequest -UseBasicParsing "$Raw/install/docker-compose.yml" -OutFile "docker-compose.yml"

$NewInstall = -not (Test-Path ".env")
if ($NewInstall) {
  $chars = [char[]]"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"
  $bytes = New-Object byte[] 18
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $Password = -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
  @"
# Tandesk settings. After editing: cd "$Dir"; docker compose up -d
# The address Claude and your phone use. Put your tunnel's HTTPS URL here.
PUBLIC_URL=http://localhost:$Port
TANDESK_PORT=$Port
ADMIN_PASSWORD=$Password
# Desktop size for new desktops: small (2 GB), medium (4 GB), large (8 GB).
DEFAULT_SIZE=small
# Stop desktops nobody used for this many minutes (0 = never).
IDLE_STOP_MINUTES=120
# All desktops together may reserve at most this share of Docker's CPUs and memory.
# Docker Desktop's own memory setting (Settings > Resources) is the outer limit; a small desktop needs 2 GB.
# Each running desktop counts at its full size. On a machine of its own, raise these (CPU may go above 100).
RESOURCE_CPU_PERCENT=50
RESOURCE_MEMORY_PERCENT=75
"@ | Set-Content -Encoding ascii ".env"
}

if ($NewInstall) { Write-Host "Pulling images (first time: a few minutes)" } else { Write-Host "Pulling the latest images" }
docker compose pull --quiet
if ($LASTEXITCODE -ne 0) { Write-Host "Couldn't pull every image; Tandesk will build the desktop image locally on first use." }
docker compose up -d --remove-orphans
if ($LASTEXITCODE -ne 0) { Fail "docker compose up failed. See: docker compose logs tandesk" }

$Url = "http://localhost:$Port"
Write-Host -NoNewline "Waiting for Tandesk"
for ($i = 0; $i -lt 60; $i++) {
  try { Invoke-WebRequest -UseBasicParsing "$Url/healthz" -TimeoutSec 3 | Out-Null; break } catch { Write-Host -NoNewline "."; Start-Sleep 2 }
}
Write-Host ""
Write-Host "Tandesk is running at $Url" -ForegroundColor Green
if ($NewInstall) { Write-Host "  Sign in with the password in $Dir\.env (ADMIN_PASSWORD)." }
@"

Next:
  1. Open $Url, sign in, and use "Connect Claude" to create a key and get the setup line.
  2. To use it from claude.ai, your phone or another machine, expose port $Port with a tunnel
     (e.g. Cloudflare Tunnel or Tailscale Funnel), then set PUBLIC_URL in $Dir\.env to the
     tunnel's https:// address and run: cd "$Dir"; docker compose up -d
"@ | Write-Host
