import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomToken } from "./crypto.ts";

export type Size = { memoryMb: number; cpus: number };

export const SIZES: Record<string, Size> = {
  small: { memoryMb: 2048, cpus: 1 },
  medium: { memoryMb: 4096, cpus: 2 },
  large: { memoryMb: 8192, cpus: 4 },
};

export type Config = ReturnType<typeof loadConfig>;

/** Secrets the server generates on first boot and keeps in DATA_DIR/secrets.json. */
type Secrets = {
  signingKey: string;
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  adminPassword?: string;
  mcpToken?: string;
};

function parseTokens(raw: string): Map<string, string> {
  // "laptop:tok1,phone:tok2" or a bare "tok" (named "default").
  const tokens = new Map<string, string>();
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf(":");
    if (i === -1) tokens.set(part, "default");
    else tokens.set(part.slice(i + 1), part.slice(0, i));
  }
  return tokens;
}

function parseProxies(raw: string): Map<string, string> {
  // "home=socks5://u:p@host:1080;de=http://u:p@gate.example:7000"
  const proxies = new Map<string, string>();
  for (const part of raw.split(/[;\n]/).map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf("=");
    if (i > 0) proxies.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return proxies;
}

export function loadConfig(env = process.env) {
  const dataDir = resolve(env.DATA_DIR ?? "./data");
  mkdirSync(dataDir, { recursive: true });

  const secretsPath = join(dataDir, "secrets.json");
  const secrets: Secrets = existsSync(secretsPath)
    ? JSON.parse(readFileSync(secretsPath, "utf8"))
    : { signingKey: randomToken(32) };

  const generated: string[] = [];
  if (!env.ADMIN_PASSWORD && !secrets.adminPassword) {
    secrets.adminPassword = randomToken(12);
    generated.push(`ADMIN_PASSWORD=${secrets.adminPassword}`);
  }
  const saveSecrets = () => writeFileSync(secretsPath, JSON.stringify(secrets, null, 2), { mode: 0o600 });
  saveSecrets();

  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${env.PORT ?? 8080}`).replace(/\/$/, "");

  return {
    port: Number(env.PORT ?? 8080),
    publicUrl,
    secureCookies: publicUrl.startsWith("https://"),
    /** Old hostnames that should permanently redirect to PUBLIC_URL (e.g. after a rename). */
    legacyHosts: new Set((env.LEGACY_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean)),
    dataDir,
    adminPassword: env.ADMIN_PASSWORD ?? secrets.adminPassword!,
    /** token -> name. Imported into the API key table on boot; manage keys in the app. */
    envTokens: parseTokens([env.MCP_TOKENS, secrets.mcpToken && `default:${secrets.mcpToken}`].filter(Boolean).join(",")),
    /** name -> upstream URL; the model only ever sees the names. */
    proxies: parseProxies(env.PROXIES ?? ""),
    desktopImage: env.DESKTOP_IMAGE || undefined,
    /** All desktops together may reserve at most this share of the host's CPUs / memory (0 = no cap). */
    cpuPercent: Number(env.RESOURCE_CPU_PERCENT ?? 30),
    memoryPercent: Number(env.RESOURCE_MEMORY_PERCENT ?? 30),
    /** Hard cap for each desktop's /home (quota disk image; 0 = plain Docker volume, no cap). */
    diskGb: Number(env.DESKTOP_DISK_GB ?? 0),
    /** Cap on what a desktop may add to its system (apt installs etc.); install_apps refuses above it. */
    systemDiskGb: Number(env.DESKTOP_SYSTEM_DISK_GB ?? 5),
    /**
     * Host directory holding every desktop's /home (quota disk images, or plain directories).
     * Together with DATA_DIR it is all the state: copy both to another machine and the desktops
     * come back there, Chromium logins included.
     */
    storageDir: env.DESKTOP_STORAGE_DIR ?? "/var/lib/tandesk",
    /** Optional container runtime for desktops, e.g. "runsc" (gVisor) for a stronger sandbox. */
    desktopRuntime: env.DESKTOP_RUNTIME || undefined,
    desktopContext: resolve(env.DESKTOP_CONTEXT ?? fileURLToPath(new URL("../../desktop", import.meta.url))),
    vmNetwork: env.VM_NETWORK || "tandesk-vms",
    /** Fixed subnet for the desktops' network (e.g. 10.0.16.0/24), so host-side services such as an
     * upstream proxy can bind to its gateway. Unset = Docker picks one. */
    vmSubnet: env.VM_NETWORK_SUBNET || undefined,
    /** Gateway of that subnet (the host's address on it); Docker's default is the first address. */
    vmGateway: env.VM_NETWORK_GATEWAY || undefined,
    defaultSize: env.DEFAULT_SIZE && SIZES[env.DEFAULT_SIZE] ? env.DEFAULT_SIZE : "medium",
    maxVms: Number(env.MAX_VMS ?? 10),
    idleStopMinutes: Number(env.IDLE_STOP_MINUTES ?? 0),
    /** Default for desktops without their own setting: put to sleep after this many idle minutes (0 = never). */
    autoSleepMinutes: Number(env.AUTO_SLEEP_MINUTES ?? 0),
    /** Hours between checks that desktops are patched: the image (apt upgrades -> rebuild) and running desktops (apt upgrade in place). 0 = off. */
    imageRefreshHours: Number(env.DESKTOP_IMAGE_REFRESH_HOURS ?? 24),
    /** A desktop asleep this many days on an outdated image is stopped, so it moves to the new image on next use. 0 = never. */
    asleepStopDays: Number(env.DESKTOP_ASLEEP_STOP_DAYS ?? 7),
    contact: env.VAPID_CONTACT ?? "mailto:admin@localhost",
    /** With an Anthropic API key, Claude works out the sign-in steps of sites without built-in ones (autologin.ts). */
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    signinModel: env.SIGNIN_MODEL || "claude-opus-5-5",
    secrets,
    saveSecrets,
    generated,
  };
}
