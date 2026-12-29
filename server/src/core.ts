// The rules: who may touch which desktop, approvals, human handoffs, and who
// is driving. MCP tools and the UI API are thin layers over this.
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SIZES, type Config } from "./config.ts";
import { randomToken, sha256 } from "./crypto.ts";
import type { ApprovalRow, Db, EgressRow, EventRow, HandoffRow, VmRow } from "./db.ts";
import { MOUSE_DEFAULTS, mergeMouse, mouseDiff, mouseOptions, type MouseOptions } from "./cursor.ts";
import type { DockerApi, Look, VmState } from "./docker.ts";
import type { Activity } from "./patching-rules.ts";
import type { Push } from "./push.ts";

export const VM_NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/** Who is calling: one MCP session (or the UI). */
export type Principal = { sessionId: string; label: string };

export class UserError extends Error {}

/** Kept in sync with desktop/rootfs/etc/chromium/policies/managed/tandesk.json (applied to older desktops). */
const CHROMIUM_POLICY = {"PasswordManagerEnabled": false, "AutofillCreditCardEnabled": false, "AutofillAddressEnabled": false, "DownloadDirectory": "/home/tandesk/Shared/Downloads", "PromptForDownloadLocation": false, "DefaultBrowserSettingEnabled": false, "MetricsReportingEnabled": false, "URLBlocklist": ["file:///home/desk", "file:///home/desk/*", "file:///proc/*", "file:///run/*"], "RestoreOnStartup": 1};

export type PowerAction = "start" | "stop" | "restart" | "sleep" | "wake";

const APPROVAL_TTL_MS = 30 * 60_000;
const HANDOFF_LINK_TTL_MS = 30 * 60_000;
const HUMAN_IDLE_RELEASE_MS = 15 * 60_000;
/** Traffic or CPU above these between two sweeps (~1 min) counts as the desktop still working. */
const BUSY_NET_BYTES = 1024 * 1024;
const BUSY_CPU_CORES = 0.5;

/** Asks a public echo service which IPv4 address a request comes from. */
const IP_ECHO = "https://api.ipify.org";
/** How often desktops with a strict proxy have their public IP checked while running. */
const EGRESS_CHECK_MS = 5 * 60_000;

export type EgressStatus = { status: "ok" | "down" | "direct" | "blocked"; public_ip: string; checked_at: number };

/** `serverIp`: the control plane's own public IP (tests stub it); "" when unknown. */
export function createCore(config: Config, db: Db, docker: DockerApi, push: Push, opts: { serverIp?: () => Promise<string> } = {}) {
  const changes = new EventEmitter().setMaxListeners(0);
  const changed = (what: string) => changes.emit("change", what);
  /** Keys an MCP session already holds, so it needn't repeat them on every call. */
  const sessionKeys = new Map<string, Map<string, string>>(); // session -> vm -> key hash
  /** Open VNC viewers per VM; a human in control with no viewer is released after a while. */
  const viewers = new Map<string, number>();
  const humanLastSeen = new Map<string, number>();
  /** Tool calls and file transfers in flight per desktop; auto-sleep never freezes one mid-call. */
  const inFlight = new Map<string, number>();
  /** Last sweep's network byte count and when the desktop last moved data or burned CPU. */
  const netSeen = new Map<string, number>();
  const lastWork = new Map<string, number>();
  /** Desktops that could not be put to sleep; auto-sleep stops trying them. */
  const sleepFailed = new Set<string>();
  /** The last public-IP check of each desktop with a proxy. */
  const egressSeen = new Map<string, EgressStatus>();

  const now = () => Date.now();
  /** Look a desktop up by its id or its current (renamed) display name. */
  const getVm = (name: string) => db.get<VmRow>("SELECT * FROM vms WHERE name = ? OR title = ? ORDER BY name = ? DESC LIMIT 1", name, name, name);
  const displayName = (vm: VmRow) => vm.title ?? vm.name;

  /** `touch` false for housekeeping (patching) that is not use of the desktop and must not reset its idle clock. */
  function log(vm: string, actor: string, action: string, detail = "", touch = true) {
    db.run("INSERT INTO events (vm, actor, action, detail, at) VALUES (?, ?, ?, ?, ?)", vm, actor, action, detail.slice(0, 500), now());
    if (touch) db.run("UPDATE vms SET last_active_at = ? WHERE name = ?", now(), vm);
  }

  function rememberKey(principal: Principal, vm: string, key: string) {
    if (!sessionKeys.has(principal.sessionId)) sessionKeys.set(principal.sessionId, new Map());
    sessionKeys.get(principal.sessionId)!.set(vm, sha256(key));
  }

  function issueKey(vm: string, holder: string): string {
    const key = `tdd_${randomToken(24)}`;
    db.run("INSERT INTO keys (id, vm, key_hash, holder, created_at) VALUES (?, ?, ?, ?, ?)", randomToken(8), vm, sha256(key), holder, now());
    return key;
  }

  // ---- desktops -----------------------------------------------------------

  /** A new desktop with a proxy is strict unless asked otherwise: it never goes out past it. */
  async function createVm(principal: Principal, name: string, size = config.defaultSize, proxy?: string, strict = true) {
    if (!VM_NAME.test(name)) throw new UserError("Name must be 3-32 chars of a-z, 0-9 and '-', starting with a letter.");
    if (!SIZES[size]) throw new UserError(`Size must be one of: ${Object.keys(SIZES).join(", ")}.`);
    if (proxy && !egress(proxy)) throw new UserError(`Unknown proxy "${proxy}". Available: ${egressNames().join(", ") || "none configured"}.`);
    if (getVm(name) || db.get("SELECT name FROM vms WHERE name = ?", name)) throw new UserError(`A desktop named "${name}" already exists. Use vm_request_access to share it.`);
    await checkBudget(name, size, true);
    const count = db.get<{ n: number }>("SELECT count(*) AS n FROM vms")!.n;
    if (count >= config.maxVms) throw new UserError(`Limit of ${config.maxVms} desktops reached (MAX_VMS). Delete one first.`);

    // The row claims the name first, so a second create of the same name can't clear this one's files.
    if (db.get("SELECT name FROM vms WHERE name = ?", name)) throw new UserError(`A desktop named "${name}" already exists.`);
    db.run(
      "INSERT INTO vms (name, size, proxy, home, controller, created_by, created_at, last_active_at) VALUES (?, ?, ?, NULL, 'agent', ?, ?, ?)",
      name, size, proxy ?? null, principal.label, now(), now(),
    );
    try {
      // A new desktop inherits nothing from a deleted one of the same name: not its home (with the
      // logins in it), nor keys, approvals or handoffs issued for it.
      await docker.remove(name, true).catch((err) => {
        throw new UserError(`An earlier desktop named "${name}" left files that can't be removed (${err.message}). Pick another name.`);
      });
      forget(name);
      const home = await docker.homeKindFor(name, null);
      db.run("UPDATE vms SET home = ? WHERE name = ?", home, name);
      await docker.create(name, size, home);
      await waitForDesktop(name);
      if (proxy) await applyProxy(name, proxy, strict);
    } catch (err) {
      db.run("DELETE FROM vms WHERE name = ?", name);
      await docker.remove(name).catch(() => {});
      throw err;
    }
    const key = issueKey(name, principal.label);
    rememberKey(principal, name, key);
    log(name, principal.label, "created", `size=${size}${proxy ? ` proxy=${proxy}${strict ? " (strict)" : ""}` : ""}`);
    changed("vms");
    return { vm: getVm(name)!, key };
  }

  async function waitForDesktop(name: string, timeoutMs = 30_000) {
    const deadline = now() + timeoutMs;
    const until = async (cmd: string[], end: number) => {
      while (now() < end) {
        const r = await docker.exec(name, cmd, { as: "desk" }).catch(() => null);
        if (r?.exitCode === 0) return true;
        await new Promise((res) => setTimeout(res, 500));
      }
      return false;
    };
    if (await until(["xdpyinfo", "-display", ":1"], deadline)) {
      // The display answers before Xfce has drawn anything, and a screenshot then is all black. Wait
      // a little for the panel too; the desktop works without it, so its absence is no failure.
      await until(["xdotool", "search", "--onlyvisible", "--class", "[Xx]fce4-panel"], Math.min(deadline, now() + 15_000));
      return;
    }
    throw new Error(`desktop ${name} did not come up within ${timeoutMs / 1000}s`);
  }

  /**
   * Bring a desktop made from an older image up to the current file layout: Claude's home
   * readable for the screen user (file pickers, uploads), shared folders, file-dialog bookmarks,
   * and the Chromium policy. Idempotent; runs once per desktop per server start. It also reads how
   * the desktop's firewall came up, so one that failed shows in the activity log instead of
   * leaving the screen ports open to Claude's shell unnoticed.
   */
  const repaired = new Set<string>();
  /** The current firewall script: desktops from an older image get it too, and it is applied again. */
  const firewall = (() => {
    try {
      return readFileSync(join(config.desktopContext, "rootfs/usr/local/bin/tandesk-firewall"), "utf8");
    } catch {
      return "";
    }
  })();
  async function repair(name: string) {
    if (repaired.has(name)) return;
    const script = `chmod 755 /home/tandesk
mkdir -p /home/tandesk/Shared/Downloads && chown tandesk:shared /home/tandesk/Shared /home/tandesk/Shared/Downloads 2>/dev/null; chmod 2775 /home/tandesk/Shared /home/tandesk/Shared/Downloads
chmod 700 /home/desk
mkdir -p /etc/chromium/policies/managed && cat > /etc/chromium/policies/managed/tandesk.json <<'JSON'
${JSON.stringify(CHROMIUM_POLICY, null, 2)}
JSON
bm=/home/desk/.config/gtk-3.0/bookmarks
if [ ! -s "$bm" ]; then mkdir -p "$(dirname "$bm")"; printf '%s\\n' 'file:///home/tandesk/Shared Shared' 'file:///home/tandesk/Shared/Downloads Downloads' "file:///home/tandesk Claude's files" > "$bm"; chown -R desk:desk /home/desk/.config/gtk-3.0; fi
rm -f /tmp/.tandesk-shot.png
${firewall && `cat > /usr/local/bin/tandesk-firewall <<'TANDESK_FIREWALL'
${firewall.trimEnd()}
TANDESK_FIREWALL
chmod 755 /usr/local/bin/tandesk-firewall
/usr/local/bin/tandesk-firewall "$(cat /etc/tandesk/egress 2>/dev/null || echo open)" && echo ok > /run/tandesk-firewall || echo failed > /run/tandesk-firewall`}
echo "TANDESK-FIREWALL $(cat /run/tandesk-firewall 2>/dev/null)"`;
    const r = await docker.exec(name, ["sh", "-c", script], { as: "root", timeoutSeconds: 30 }).catch((e) => ({ exitCode: -1, stdout: Buffer.alloc(0), stderr: Buffer.from(String(e)) }));
    if (r.exitCode !== 0) return console.warn(`[repair] ${name}: ${r.stderr.toString().slice(0, 200)}`);
    repaired.add(name);
    if (/^TANDESK-FIREWALL failed/m.test(r.stdout.toString())) {
      console.warn(`[core] ${name}: the desktop's firewall did not come up`);
      log(name, "tandesk", "firewall failed", "The desktop's firewall did not come up, so Claude's shell may reach the screen and DevTools ports. Restart the desktop; if it stays, see tandesk-firewall in docs/ARCHITECTURE.md.", false);
    }
  }

  /** Start a stopped desktop transparently before any tool touches it. */
  async function ensureRunning(name: string): Promise<VmState> {
    let state = await docker.state(name);
    let why = "container was missing";
    const outdated = state === "stopped" ? await docker.outdated(name) : null;
    if (outdated) {
      // A stopped desktop is rebuilt the same way as a missing one: same /home, proxy, packages.
      console.warn(`[core] ${name}: rebuilding the container (${outdated})`);
      await docker.removeContainer(name);
      [state, why] = ["missing", outdated];
    }
    if (state === "missing") {
      // Removed outside Tandesk (a host cleanup job), or the state was moved to a new machine:
      // rebuild it around the kept /home, then put back its proxy and packages.
      const vm = getVm(name);
      if (!vm) throw new UserError(`No desktop "${name}".`);
      await checkBudget(name, vm.size);
      console.warn(`[core] ${name} had no container; recreating it`);
      const home = await docker.homeKindFor(name, vm.home);
      await docker.create(name, vm.size, home, vm);
      db.run("UPDATE vms SET home = ? WHERE name = ?", home, name);
      await waitForDesktop(name);
      if (vm.proxy) await applyProxy(name, vm.proxy).then(() => verifyEgressSoon(name));
      const missing = await reinstallPackages(name);
      log(name, "tandesk", "recreated", `${why}; /home kept${missing ? `, could not reinstall: ${missing}` : ""}`);
      changed("vms");
    }
    if (state === "paused") {
      await docker.unpause(name);
      changed("vms");
      afterWake(name);
      // Set the route again after a sleep too: a proxy that was down while it slept must not have
      // left it on the fallback, and the check after it catches one that still leads out directly.
      const vm = getVm(name);
      if (vm?.proxy) await applyProxy(name, vm.proxy).then(() => verifyEgressSoon(name), (e) => console.warn(`[egress] ${name}:`, e.message));
    }
    if (state === "stopped") {
      const vm = getVm(name);
      await checkBudget(name, vm?.size ?? config.defaultSize);
      await docker.start(name);
      await waitForDesktop(name);
      // The route may have been edited while the desktop was off.
      if (vm?.proxy) await applyProxy(name, vm.proxy).then(() => verifyEgressSoon(name));
      changed("vms");
    }
    await repair(name);
    return "running";
  }

  const packagesOf = (vm: VmRow): string[] => (vm.packages ? JSON.parse(vm.packages) : []);

  /** Remember packages Claude installed, so a rebuilt container gets them back. */
  function recordPackages(name: string, packages: string[]) {
    const vm = getVm(name);
    if (!vm) return;
    db.run("UPDATE vms SET packages = ? WHERE name = ?", JSON.stringify([...new Set([...packagesOf(vm), ...packages])]), vm.name);
  }

  /** Reinstall recorded packages; returns the ones that failed ("" when all went in). */
  async function reinstallPackages(name: string): Promise<string> {
    const packages = packagesOf(getVm(name)!);
    if (!packages.length) return "";
    const failed: string[] = [];
    await docker.exec(name, ["apt-get", "update", "-qq", "-o", "DPkg::Lock::Timeout=300"], { as: "root", timeoutSeconds: 300 }).catch(() => {});
    for (const p of packages) {
      const r = await docker.exec(name, ["apt-get", "install", "-y", "-qq", "--no-install-recommends", p], { as: "root", timeoutSeconds: 1200, env: ["DEBIAN_FRONTEND=noninteractive"] }).catch(() => null);
      if (r?.exitCode !== 0) failed.push(p);
    }
    return failed.join(" ");
  }

  // Desktops from before packages were recorded: take them from the install_apps log once.
  for (const vm of db.all<VmRow>("SELECT * FROM vms WHERE packages IS NULL")) {
    const logged = db.all<EventRow>("SELECT * FROM events WHERE vm = ? AND action = 'install'", vm.name).flatMap((e) => e.detail.split(/\s+/).filter(Boolean));
    db.run("UPDATE vms SET packages = ? WHERE name = ?", JSON.stringify([...new Set(logged)]), vm.name);
  }

  /** Record where existing desktops keep /home, so a move to another machine rebuilds them right. */
  async function recordHomes() {
    for (const vm of db.all<VmRow>("SELECT * FROM vms WHERE home IS NULL")) {
      const home = await docker.homeKindOf(vm.name).catch(() => null);
      if (home) db.run("UPDATE vms SET home = ? WHERE name = ?", home, vm.name);
    }
  }

  async function listVms() {
    const states = await docker.states();
    return db.all<VmRow>("SELECT * FROM vms ORDER BY created_at").map((vm) => ({
      ...vm,
      state: states.get(vm.name) ?? ("missing" as VmState),
      viewers: viewers.get(vm.name) ?? 0,
      autoSleep: autoSleepOf(vm),
      look: { screen: vm.screen, timezone: vm.timezone, language: vm.language },
      cursor: mouseOptions(vm.mouse),
      egress: egressSeen.get(vm.name) ?? null,
    }));
  }

  /** What all desktops may reserve together, and what running ones reserve now. */
  async function budget() {
    const host = await docker.hostResources();
    const states = await docker.states();
    const used = { cpus: 0, memoryMb: 0 };
    for (const vm of db.all<VmRow>("SELECT * FROM vms")) {
      // A sleeping desktop still holds its memory, so it counts.
      if (states.get(vm.name) !== "running" && states.get(vm.name) !== "paused") continue;
      const s = SIZES[vm.size] ?? SIZES.medium;
      used.cpus += s.cpus;
      used.memoryMb += s.memoryMb;
    }
    return {
      cpus: { used: used.cpus, max: config.cpuPercent ? Math.floor((host.cpus * config.cpuPercent) / 100) : host.cpus, host: host.cpus },
      memoryMb: { used: used.memoryMb, max: config.memoryPercent ? Math.floor((host.memoryBytes / 1048576) * config.memoryPercent / 100) : Math.floor(host.memoryBytes / 1048576), host: Math.floor(host.memoryBytes / 1048576) },
      percent: { cpu: config.cpuPercent, memory: config.memoryPercent },
      diskGb: config.diskGb || null,
      systemDiskGb: config.systemDiskGb,
    };
  }

  /** Refuse to start (or create) a desktop that would push running desktops past the budget. */
  async function checkBudget(name: string, size: string, creating = false) {
    const b = await budget();
    const s = SIZES[size] ?? SIZES.medium;
    const states = await docker.states();
    const running = states.get(name) === "running" || states.get(name) === "paused";
    const cpus = b.cpus.used + (running ? 0 : s.cpus);
    const mem = b.memoryMb.used + (running ? 0 : s.memoryMb);
    const gb = (mb: number) => (mb / 1024).toFixed(1);
    // The ways out: a size that fits (only for a new desktop), and the settings that set the budget.
    const sizesWithin = (cpuRoom: number, memRoom: number) =>
      creating ? Object.keys(SIZES).filter((k) => SIZES[k].cpus <= cpuRoom && SIZES[k].memoryMb <= memRoom) : [];
    const settings = (cpuShort: boolean, memShort: boolean) =>
      [cpuShort && "RESOURCE_CPU_PERCENT", memShort && "RESOURCE_MEMORY_PERCENT"].filter(Boolean).join(" and ") + " in Tandesk's .env";
    if (!running && (s.cpus > b.cpus.max || s.memoryMb > b.memoryMb.max)) {
      const other = sizesWithin(b.cpus.max, b.memoryMb.max);
      throw new UserError(
        `A ${size} desktop needs ${s.cpus} CPU and ${gb(s.memoryMb)} GB, more than this server allows all desktops together ` +
          `(${b.cpus.max} CPU and ${gb(b.memoryMb.max)} GB). ${other.length ? `Use size ${other.join(" or ")}, or raise` : "Raise"} ` +
          `${settings(s.cpus > b.cpus.max, s.memoryMb > b.memoryMb.max)}.`,
      );
    }
    if (cpus > b.cpus.max || mem > b.memoryMb.max) {
      const other = sizesWithin(b.cpus.max - b.cpus.used, b.memoryMb.max - b.memoryMb.used);
      throw new UserError(
        `Resource budget full: running desktops reserve ${b.cpus.used}/${b.cpus.max} CPUs and ${gb(b.memoryMb.used)}/${gb(b.memoryMb.max)} GB ` +
          `(${config.cpuPercent || 100}% CPU / ${config.memoryPercent || 100}% memory of this machine); "${name}" (${size}) needs ${s.cpus} CPU and ${gb(s.memoryMb)} GB. ` +
          `Stop a desktop you don't need${other.length ? `, use size ${other.join(" or ")}` : ""}, or raise ${settings(cpus > b.cpus.max, mem > b.memoryMb.max)}.`,
      );
    }
  }

  /** Runs before a desktop's container stops or restarts (main wires in a clean Chromium quit). */
  let beforeStop = async (_name: string) => {};
  const onBeforeStop = (fn: (name: string) => Promise<void>) => void (beforeStop = fn);
  /** Runs (not awaited) after a sleeping desktop wakes; patching hooks in to update it in the background. */
  let afterWake = (_name: string) => {};
  const onWake = (fn: (name: string) => void) => void (afterWake = fn);

  async function stopVm(name: string) {
    if ((await docker.state(name)) === "running") await beforeStop(name);
    await docker.stop(name);
  }

  /**
   * Change a desktop's size. Docker sets the new limits on the container in place; under gVisor the
   * desktop itself sees the new memory only after a restart, which the caller is told. Growing a
   * running or sleeping desktop must fit the budget like a start would.
   */
  async function resizeVm(name: string, size: string, actor: string): Promise<{ size: string; restart_needed: boolean }> {
    if (!SIZES[size]) throw new UserError(`Size must be one of: ${Object.keys(SIZES).join(", ")}.`);
    const vm = getVm(name);
    if (!vm) throw new UserError(`No desktop "${name}".`);
    if (vm.size === size) return { size, restart_needed: false };
    const state = await docker.state(vm.name);
    const live = state === "running" || state === "paused";
    if (live) {
      const b = await budget();
      const [from, to] = [SIZES[vm.size] ?? SIZES.medium, SIZES[size]];
      const cpus = b.cpus.used - from.cpus + to.cpus;
      const mem = b.memoryMb.used - from.memoryMb + to.memoryMb;
      if (cpus > b.cpus.max || mem > b.memoryMb.max) {
        throw new UserError(`Resource budget full: as ${size}, "${displayName(vm)}" would bring running desktops to ${cpus}/${b.cpus.max} CPUs and ${(mem / 1024).toFixed(1)}/${(b.memoryMb.max / 1024).toFixed(1)} GB. Stop a desktop you don't need first.`);
      }
    }
    if (state !== "missing") await docker.resize(vm.name, size);
    db.run("UPDATE vms SET size = ? WHERE name = ?", size, vm.name);
    log(vm.name, actor, "resized", `${vm.size} → ${size}`);
    changed("vms");
    return { size, restart_needed: live && !!config.desktopRuntime };
  }

  /**
   * Screen size, time zone and browser language, so a desktop can match where its IP is. They are
   * fixed when the container is made, so a change rebuilds it around the kept /home.
   */
  async function setLook(name: string, look: Look, actor: string): Promise<Look> {
    const vm = getVm(name);
    if (!vm) throw new UserError(`No desktop "${name}".`);
    const next = { screen: vm.screen, timezone: vm.timezone, language: vm.language };
    for (const k of ["screen", "timezone", "language"] as const) if (look[k] !== undefined) next[k] = look[k] || null;
    const s = next.screen?.match(/^(\d{3,4})x(\d{3,4})$/);
    if (next.screen && !(s && +s[1] >= 800 && +s[1] <= 3840 && +s[2] >= 600 && +s[2] <= 2160)) throw new UserError("Screen must be WIDTHxHEIGHT, from 800x600 to 3840x2160.");
    if (next.timezone && next.timezone !== "UTC" && !Intl.supportedValuesOf("timeZone").includes(next.timezone)) throw new UserError(`Unknown time zone "${next.timezone}"; use an IANA name like Europe/Prague.`);
    if (next.language && !/^[a-z]{2,3}(-[A-Z]{2})?$/.test(next.language)) throw new UserError("Language must be a tag like cs-CZ or en-US.");
    if (next.screen === vm.screen && next.timezone === vm.timezone && next.language === vm.language) return next;
    db.run("UPDATE vms SET screen = ?, timezone = ?, language = ? WHERE name = ?", next.screen, next.timezone, next.language, vm.name);
    log(vm.name, actor, "look", Object.entries(next).map(([k, v]) => `${k}=${v ?? "default"}`).join(" "));
    const state = await docker.state(vm.name);
    if (state !== "missing") {
      if (state === "running" || state === "paused") await docker.stop(vm.name);
      await docker.removeContainer(vm.name);
      if (state !== "stopped") await ensureRunning(vm.name);
    }
    changed("vms");
    return next;
  }

  async function power(name: string, action: PowerAction, actor: string) {
    const state = await docker.state(name);
    if (action === "start" || action === "wake") await ensureRunning(name);
    else if (action === "sleep") {
      if (state === "stopped") throw new UserError(`"${name}" is stopped; there is nothing to put to sleep.`);
      if (state === "running") await docker.pause(name);
    } else if (action === "stop") await stopVm(name);
    else if (state !== "missing" && (await docker.outdated(name))) {
      // Restart is how a running desktop moves to a new runtime or network: stop, then rebuild.
      await stopVm(name);
      await ensureRunning(name);
    } else {
      if (state === "running") await beforeStop(name);
      await docker.restart(name);
      await waitForDesktop(name);
      const vm = getVm(name);
      if (vm?.proxy) await applyProxy(name, vm.proxy).then(() => verifyEgressSoon(name));
    }
    log(name, actor, action);
    changed("vms");
  }

  /** Run fn while counting it as activity on the desktop (tool calls, uploads, downloads). */
  async function track<T>(asked: string | undefined, fn: () => Promise<T>): Promise<T> {
    const name = asked ? getVm(asked)?.name : undefined;
    if (!name) return fn();
    inFlight.set(name, (inFlight.get(name) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      inFlight.set(name, (inFlight.get(name) ?? 1) - 1);
      db.run("UPDATE vms SET last_active_at = ? WHERE name = ?", now(), name);
    }
  }

  /** Like track, but for housekeeping: counts as in flight (no sleep mid-job) without counting as use. */
  async function hold<T>(name: string, fn: () => Promise<T>): Promise<T> {
    inFlight.set(name, (inFlight.get(name) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      inFlight.set(name, (inFlight.get(name) ?? 1) - 1);
    }
  }

  /** What is going on at a desktop right now, for deciding whether housekeeping may touch it. */
  const activity = (name: string): Activity & { lastActiveAt: number } => ({
    inFlight: inFlight.get(name) ?? 0,
    controller: getVm(name)?.controller ?? "agent",
    viewers: viewers.get(name) ?? 0,
    handoffAt: db.get<{ at: number | null }>("SELECT max(coalesce(redeemed_at, created_at)) AS at FROM handoffs WHERE vm = ? AND status IN ('pending', 'active')", name)?.at ?? null,
    lastActiveAt: Math.max(getVm(name)?.last_active_at ?? 0, lastWork.get(name) ?? 0, humanLastSeen.get(name) ?? 0),
  });

  /** How Claude's pointer moves on this desktop (cursor.ts); change = only the fields to set, null = defaults. */
  function setMouse(name: string, change: Record<string, unknown> | null, actor: string): MouseOptions {
    const vm = getVm(name);
    if (!vm) throw new UserError(`No desktop "${name}".`);
    let next: MouseOptions;
    try {
      next = change ? mergeMouse(mouseOptions(vm.mouse), change) : { ...MOUSE_DEFAULTS };
    } catch (e: any) {
      throw new UserError(`Mouse option ${e.message}.`);
    }
    const diff = mouseDiff(next);
    db.run("UPDATE vms SET mouse = ? WHERE name = ?", Object.keys(diff).length ? JSON.stringify(diff) : null, vm.name);
    log(vm.name, actor, "mouse", Object.keys(diff).length ? Object.entries(diff).map(([k, v]) => `${k}=${v}`).join(" ") : "defaults");
    changed("vms");
    return next;
  }

  const autoSleepOf = (vm: VmRow) => vm.auto_sleep_minutes ?? config.autoSleepMinutes;

  /** null = back to the server default. */
  function setAutoSleep(name: string, minutes: number | null, actor: string) {
    if (minutes != null && (!Number.isInteger(minutes) || minutes < 0 || minutes > 10_080)) throw new UserError("Minutes must be a whole number from 0 (never) to 10080.");
    db.run("UPDATE vms SET auto_sleep_minutes = ? WHERE name = ?", minutes, name);
    log(name, actor, "auto-sleep", minutes == null ? `default (${config.autoSleepMinutes} min)` : minutes ? `${minutes} min` : "off");
    changed("vms");
  }

  /** Change the display name. The internal id (container, disk, keys) stays, so nothing breaks. */
  function renameVm(name: string, next: string, actor: string) {
    const vm = getVm(name);
    if (!vm) throw new UserError(`No desktop named "${name}".`);
    if (!VM_NAME.test(next)) throw new UserError("Name must be 3-32 chars of a-z, 0-9 and '-', starting with a letter.");
    const clash = db.get<VmRow>("SELECT * FROM vms WHERE (name = ? OR title = ?) AND name != ?", next, next, vm.name);
    if (clash) throw new UserError(`"${next}" is already taken by another desktop.`);
    db.run("UPDATE vms SET title = ? WHERE name = ?", next === vm.name ? null : next, vm.name);
    log(vm.name, actor, "renamed", `${displayName(vm)} → ${next}`);
    changed("vms");
  }

  async function deleteVm(name: string, actor: string) {
    await docker.remove(name);
    db.run("DELETE FROM vms WHERE name = ?", name);
    forget(name);
    db.run("INSERT INTO events (vm, actor, action, detail, at) VALUES (?, ?, 'deleted', '', ?)", name, actor, now());
    changed("vms");
    changed("approvals");
  }

  /** Ends every grant for a desktop name: keys, open approvals, keys not yet collected, handoffs. */
  function forget(name: string) {
    db.run("UPDATE keys SET revoked_at = ? WHERE vm = ? AND revoked_at IS NULL", now(), name);
    db.run("UPDATE approvals SET status = 'expired', decided_at = ? WHERE vm = ? AND status = 'pending'", now(), name);
    db.run("UPDATE approvals SET issued_key = NULL WHERE vm = ? AND issued_key IS NOT NULL", name);
    db.run("UPDATE handoffs SET status = 'cancelled' WHERE vm = ? AND status IN ('pending', 'active')", name);
    for (const set of sessionKeys.values()) set.delete(name);
  }

  /**
   * Upstream credentials go into a root-only gost config (never argv, where `ps` shows them),
   * and with a proxy on, the desktop's firewall lets only gost leave the box.
   */
  async function applyProxy(name: string, proxy: string | null, strict?: boolean) {
    const route = proxy ? egress(proxy) : undefined;
    if (proxy && !route) throw new UserError(`Unknown proxy "${proxy}".`);
    if (!proxy && strict) throw new UserError("Strict needs a proxy: with none, the desktop would have no way out.");
    // Unchanged when not given; off with no proxy.
    const failClosed = !!proxy && (strict ?? !!getVm(name)?.proxy_strict);
    // A strict desktop never takes the route's fallback: while the proxy is down, nothing leaves.
    await docker.putFile(name, "/etc/tandesk/gost.json", Buffer.from(gostConfig(route?.url, !!route?.fallback && !failClosed)), 0o600, "root");
    // Strict even with a fallback: the direct leg is gost's own, never an app going around it.
    const r = await docker.exec(name, ["/usr/local/bin/tandesk-proxy-reload", route ? "strict" : "open"], { as: "root" });
    if (r.exitCode !== 0) throw new Error(`proxy switch failed: ${r.stderr.toString() || r.stdout.toString()}`);
    db.run("UPDATE vms SET proxy = ?, proxy_strict = ? WHERE name = ?", proxy, failClosed ? 1 : 0, name);
    if (!proxy) egressSeen.delete(name);
    changed("vms");
  }

  let serverIpCache = { ip: "", at: 0 };
  async function serverIp(): Promise<string> {
    if (opts.serverIp) return opts.serverIp();
    if (serverIpCache.ip && now() - serverIpCache.at < 10 * 60_000) return serverIpCache.ip;
    const ip = await fetch(IP_ECHO, { signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? r.text() : ""), () => "");
    if (isIp(ip.trim())) serverIpCache = { ip: ip.trim(), at: now() };
    return serverIpCache.ip;
  }

  /**
   * Which public IP the desktop's traffic leaves from, asked through its own proxy. Leaving from
   * the server's own IP means it went around the proxy: a fallback (logged), or on a strict
   * desktop a fault, so its proxy is stopped (nothing leaves) and the owner is notified. A strict
   * desktop whose proxy is down is offline; that is notified too. Changes only are logged.
   */
  async function checkEgress(name: string): Promise<EgressStatus | null> {
    const vm = getVm(name);
    if (!vm?.proxy) return (egressSeen.delete(name), null);
    const r = await docker.exec(name, ["curl", "-s", "-m", "15", "--proxy", "http://127.0.0.1:3128", IP_ECHO], { as: "desk", timeoutSeconds: 25 }).catch(() => null);
    const out = r?.exitCode === 0 ? r.stdout.toString().trim() : "";
    const ip = isIp(out) ? out : "";
    const own = ip ? await serverIp() : "";
    const strict = !!vm.proxy_strict;
    let status: EgressStatus["status"] = !ip ? "down" : ip === own ? "direct" : "ok";
    if (status === "direct" && strict) {
      // Stop the local proxy: the firewall lets nothing else out, so the desktop goes offline.
      await docker.exec(name, ["supervisorctl", "stop", "gost"], { as: "root" }).catch(() => null);
      status = "blocked";
    }
    const prev = egressSeen.get(name)?.status;
    const seen = { status, public_ip: ip, checked_at: now() };
    egressSeen.set(name, seen);
    if (status !== prev) {
      const shown = displayName(vm);
      const detail = {
        ok: `via ${vm.proxy}, public IP ${ip}`,
        down: `${vm.proxy} does not answer${strict ? "; strict, so the desktop is offline until it does" : ""}`,
        direct: `${vm.proxy} is down, the fallback goes out directly from the server's IP ${ip}`,
        blocked: `traffic left from the server's own IP ${ip} instead of through ${vm.proxy}; the proxy is stopped, the desktop is offline until a check passes`,
      }[status];
      log(name, "tandesk", `egress ${status}`, detail, false);
      if (strict && (status === "blocked" || status === "down")) {
        await push.send({ title: `${shown}: offline, ${vm.proxy} ${status === "down" ? "is down" : "was bypassed"}`, body: detail, url: `/#/vm/${name}`, tag: `egress-${name}` }).catch(() => {});
      }
      changed("vms");
    }
    return seen;
  }
  /** After a start, restart or wake: check in the background, the desktop is usable meanwhile. */
  const verifyEgressSoon = (name: string) => void checkEgress(name).catch((e) => console.warn(`[egress] ${name}:`, e?.message ?? e));
  /** Strict desktops are checked every few minutes; a blocked one gets its proxy back to try again. */
  async function sweepEgress(t: number) {
    const strict = db.all<VmRow>("SELECT * FROM vms WHERE proxy IS NOT NULL AND proxy_strict = 1");
    if (!strict.length) return;
    const states = await docker.states().catch(() => new Map());
    for (const vm of strict) {
      if (states.get(vm.name) !== "running") continue;
      const seen = egressSeen.get(vm.name);
      if (seen && t - seen.checked_at < EGRESS_CHECK_MS) continue;
      if (seen?.status === "blocked") {
        // Re-applying restarts gost, so the check sees the route as it is now; it stops gost again if not.
        await applyProxy(vm.name, vm.proxy).catch((e) => console.warn(`[egress] ${vm.name}:`, e.message));
      }
      await checkEgress(vm.name).catch((e) => console.warn(`[egress] ${vm.name}:`, e?.message ?? e));
    }
  }

  // ---- egress routes --------------------------------------------------------
  // Upstreams live in the database so the owner can add and change them at runtime. PROXIES in the
  // environment seeds them (and keeps its URLs current); the model only ever sees names.

  for (const [name, url] of config.proxies) {
    db.run("INSERT INTO egress (name, url, source, created_at) VALUES (?, ?, 'env', ?) ON CONFLICT(name) DO UPDATE SET url = excluded.url, source = 'env'", name, url, now());
  }
  const egress = (name: string) => db.get<EgressRow>("SELECT * FROM egress WHERE name = ?", name);
  const egressNames = () => db.all<EgressRow>("SELECT name FROM egress ORDER BY name").map((e) => e.name);

  /** For the owner's settings: credentials masked, and which desktops use each route. */
  function listEgress() {
    return db.all<EgressRow>("SELECT * FROM egress ORDER BY name").map((e) => {
      let shown = e.url;
      try {
        const u = new URL(e.url);
        if (u.password) u.password = "***";
        shown = u.toString();
      } catch {}
      const usedBy = db.all<VmRow>("SELECT name, title FROM vms WHERE proxy = ?", e.name).map((v) => v.title ?? v.name);
      return { name: e.name, url: shown, fallback: !!e.fallback, source: e.source, used_by: usedBy };
    });
  }

  /** Add or change a route; running desktops that use it switch over right away. */
  async function saveEgress(name: string, url: string | undefined, fallback: boolean) {
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) throw new UserError("Name: 1-32 chars of a-z, 0-9 and '-'.");
    const existing = egress(name);
    if (url) {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        throw new UserError("URL must look like socks5://user:pass@host:1080 or http://host:3128.");
      }
      if (!["http:", "https:", "socks5:", "socks5h:"].includes(u.protocol) || !u.hostname) throw new UserError("URL must be http://, https:// or socks5:// with a host.");
      if (existing?.source === "env") throw new UserError(`"${name}" comes from PROXIES; change its URL there.`);
    } else if (!existing) throw new UserError("A new route needs a URL.");
    db.run(
      "INSERT INTO egress (name, url, fallback, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET url = excluded.url, fallback = excluded.fallback",
      name, url ?? existing!.url, fallback ? 1 : 0, now(),
    );
    const states = await docker.states();
    for (const vm of db.all<VmRow>("SELECT * FROM vms WHERE proxy = ?", name)) {
      if (states.get(vm.name) === "running") await applyProxy(vm.name, name).catch((e) => console.warn(`[egress] ${vm.name}:`, e.message));
    }
    changed("vms");
  }

  function deleteEgress(name: string) {
    const e = egress(name);
    if (!e) throw new UserError(`No route "${name}".`);
    if (e.source === "env") throw new UserError(`"${name}" comes from PROXIES; remove it there.`);
    const users = db.all<VmRow>("SELECT name, title FROM vms WHERE proxy = ?", name).map((v) => v.title ?? v.name);
    if (users.length) throw new UserError(`Still used by ${users.join(", ")}. Switch them to another route first.`);
    db.run("DELETE FROM egress WHERE name = ?", name);
    changed("vms");
  }

  // ---- access -------------------------------------------------------------

  /** The session holds a key for this desktop that hasn't been revoked; marks it used. */
  function hasSessionAccess(principal: Principal, name: string) {
    const hash = sessionKeys.get(principal.sessionId)?.get(name);
    if (!hash) return false;
    return Number(db.run("UPDATE keys SET last_used_at = ? WHERE key_hash = ? AND vm = ? AND revoked_at IS NULL", now(), hash, name).changes) === 1;
  }

  /** The gate in front of every desktop-scoped tool. Returns the VM, started. */
  async function authorize(principal: Principal, name: string, key?: string): Promise<VmRow> {
    const vm = await authorizeNoStart(principal, name, key);
    await ensureRunning(vm.name);
    return vm;
  }

  async function authorizeNoStart(principal: Principal, asked: string, key?: string): Promise<VmRow> {
    const vm = getVm(asked);
    if (!vm) throw new UserError(`No desktop named "${asked}". Call vm_list, or vm_create to make one.`);
    const name = vm.name;
    if (key) {
      const row = db.get<{ vm: string }>("SELECT vm FROM keys WHERE key_hash = ? AND revoked_at IS NULL", sha256(key));
      if (!row || row.vm !== name) throw new UserError(`That key is not valid for "${name}".`);
      rememberKey(principal, name, key);
      db.run("UPDATE keys SET last_used_at = ? WHERE key_hash = ?", now(), sha256(key));
    } else if (!hasSessionAccess(principal, name)) {
      throw new UserError(
        `This session has no access to "${name}". Pass the key you got from vm_create / vm_request_access, ` +
          `or call vm_request_access to ask the owner for approval.`,
      );
    }
    return vm;
  }

  /** Desktops whose screen the control plane holds for itself (a sign-in from the vault is typing). */
  const heldScreens = new Set<string>();
  const holdScreen = (name: string, on: boolean) => void (on ? heldScreens.add(name) : heldScreens.delete(name));

  /** Mutating input (mouse, keyboard, browser actions) waits while a human is driving. */
  function assertAgentControl(vm: VmRow) {
    if (heldScreens.has(vm.name)) {
      throw new UserError(`A sign-in from the owner's vault is running on "${displayName(vm)}", so screen and browser tools are paused. Shell and file tools still work. Wait until the owner hands it back, then retry.`);
    }
    const fresh = getVm(vm.name);
    if (fresh?.controller === "human") {
      throw new UserError(
        `A human has taken over "${displayName(fresh)}" right now, so screen and browser tools are paused (you can't see what they type). ` +
          `Shell and file tools still work. Wait (wait_for_human if you asked for help) and retry after they hand it back.`,
      );
    }
  }


  async function requestAccess(principal: Principal, asked: string, reason: string) {
    const vm = getVm(asked);
    if (!vm) throw new UserError(`No desktop named "${asked}".`);
    const name = vm.name;
    if (hasSessionAccess(principal, name)) return { status: "approved" as const, alreadyHadAccess: true };
    const id = `apr_${randomToken(9)}`;
    db.run(
      "INSERT INTO approvals (id, kind, vm, requester, reason, created_at) VALUES (?, 'access', ?, ?, ?, ?)",
      id, name, principal.label, reason.slice(0, 500), now(),
    );
    log(name, principal.label, "access requested", reason);
    changed("approvals");
    await push.send({ title: `Access to ${name}?`, body: `${principal.label}: ${reason}`.slice(0, 180), url: `/#/approvals`, tag: id });
    return { status: "pending" as const, approvalId: id };
  }

  async function requestRoot(principal: Principal, name: string, reason: string) {
    const id = `apr_${randomToken(9)}`;
    db.run(
      "INSERT INTO approvals (id, kind, vm, requester, reason, created_at) VALUES (?, 'root', ?, ?, ?, ?)",
      id, name, principal.label, reason.slice(0, 500), now(),
    );
    log(name, principal.label, "root requested", reason);
    changed("approvals");
    await push.send({ title: `Root on ${name}?`, body: `${principal.label}: ${reason}`.slice(0, 180), url: `/#/approvals`, tag: id });
    return id;
  }

  function setRoot(name: string, on: boolean, actor: string) {
    db.run("UPDATE vms SET root = ? WHERE name = ?", on ? 1 : 0, name);
    log(name, actor, on ? "root on" : "root off");
    changed("vms");
  }

  async function requestDelete(principal: Principal, name: string) {
    const id = `apr_${randomToken(9)}`;
    db.run(
      "INSERT INTO approvals (id, kind, vm, requester, reason, created_at) VALUES (?, 'delete', ?, ?, ?, ?)",
      id, name, principal.label, "Delete this desktop and its home volume", now(),
    );
    log(name, principal.label, "delete requested");
    changed("approvals");
    await push.send({ title: `Delete ${name}?`, body: `${principal.label} wants to delete it`, url: `/#/approvals`, tag: id });
    return id;
  }

  /**
   * Long-poll an approval. When an access request is approved, the key is handed over exactly once,
   * and only within APPROVAL_TTL_MS of the approval (see sweep).
   */
  async function waitApproval(principal: Principal, id: string, waitSeconds: number) {
    const deadline = now() + Math.min(Math.max(waitSeconds, 0), 50) * 1000;
    for (;;) {
      const row = db.get<ApprovalRow>("SELECT * FROM approvals WHERE id = ?", id);
      if (!row) throw new UserError(`Unknown approval "${id}".`);
      if (row.status !== "pending" || now() >= deadline) {
        let key: string | undefined;
        if (row.status === "approved" && row.kind === "access" && row.issued_key) {
          key = row.issued_key;
          db.run("UPDATE approvals SET issued_key = NULL WHERE id = ?", id);
          rememberKey(principal, row.vm, key);
        }
        return { ...row, issued_key: undefined, key };
      }
      await onceChanged(deadline - now());
    }
  }

  async function decideApproval(id: string, approve: boolean) {
    const row = db.get<ApprovalRow>("SELECT * FROM approvals WHERE id = ? AND status = 'pending'", id);
    if (!row) throw new UserError("Approval not found or already decided.");
    const vm = db.get<VmRow>("SELECT * FROM vms WHERE name = ?", row.vm);
    if (!vm || vm.created_at > row.created_at) {
      // Asked for a desktop that was deleted since: nothing may reach a new one of the same name.
      db.run("UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ?", now(), id);
      changed("approvals");
      throw new UserError("That desktop was deleted, so this request has lapsed.");
    }
    if (approve && row.kind === "delete") await deleteVm(row.vm, `you (approved for ${row.requester})`);
    if (approve && row.kind === "root") setRoot(row.vm, true, `you (approved for ${row.requester})`);
    const key = approve && row.kind === "access" ? issueKey(row.vm, row.requester) : null;
    db.run("UPDATE approvals SET status = ?, decided_at = ?, issued_key = ? WHERE id = ?", approve ? "approved" : "denied", now(), key, id);
    if (row.kind === "access") log(row.vm, "you", approve ? "access approved" : "access denied", row.requester);
    changed("approvals");
  }

  const listKeys = (vm: string) =>
    db.all<{ id: string; holder: string; created_at: number; last_used_at: number | null; revoked_at: number | null }>(
      "SELECT id, holder, created_at, last_used_at, revoked_at FROM keys WHERE vm = ? ORDER BY revoked_at IS NOT NULL, created_at DESC",
      vm,
    );

  function revokeKey(vm: string, id: string) {
    const r = db.run("UPDATE keys SET revoked_at = ? WHERE id = ? AND vm = ? AND revoked_at IS NULL", now(), id, vm);
    if (Number(r.changes) !== 1) throw new UserError("Key not found or already revoked.");
    log(vm, "you", "key revoked", id);
  }

  const pendingApprovals = () => db.all<ApprovalRow>("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at");

  // ---- human control & handoffs -------------------------------------------

  function setController(name: string, controller: "agent" | "human", actor: string) {
    const vm = getVm(name);
    if (!vm || vm.controller === controller) return;
    db.run("UPDATE vms SET controller = ? WHERE name = ?", controller, name);
    if (controller === "human") humanLastSeen.set(name, now());
    log(name, actor, controller === "human" ? "took over" : "handed back");
    changed("vms");
  }

  /** `note`: what Tandesk tried or knows (the account usually used here), added to the notification. */
  async function requestHuman(principal: Principal, name: string, reason: string, note = "") {
    const token = randomToken(32);
    const id = `hnd_${randomToken(9)}`;
    db.run(
      "INSERT INTO handoffs (id, vm, reason, requester, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id, name, reason.slice(0, 500), principal.label, sha256(token), now(), now() + HANDOFF_LINK_TTL_MS,
    );
    log(name, principal.label, "asked for a human", reason);
    changed("handoffs");
    // The push goes to the signed-in app, not the token link.
    // Continue (done) and Cancel act from the notification itself, so the owner can resume Claude's
    // task after signing in without opening the app again.
    await push.send({ title: `${name} needs you`, body: `${reason.slice(0, 180)}${note ? `\n${note.slice(0, 160)}` : ""}`, url: `/#/vm/${name}?handoff=${id}`, tag: id, handoff: id });
    return { id, link: `${config.publicUrl}/h/${token}` };
  }

  /** First click on a handoff link wins; later clicks (without the cookie it set) get nothing. */
  /** Is this handoff link still unused and unexpired? Only looks, never redeems (HEAD /h/<token>). */
  function peekHandoff(token: string): boolean {
    return !!db.get("SELECT 1 AS ok FROM handoffs WHERE token_hash = ? AND status = 'pending' AND redeemed_at IS NULL AND expires_at > ?", sha256(token), now());
  }

  function redeemHandoff(token: string): HandoffRow | null {
    const r = db.run(
      "UPDATE handoffs SET status = 'active', redeemed_at = ? WHERE token_hash = ? AND status = 'pending' AND redeemed_at IS NULL AND expires_at > ?",
      now(), sha256(token), now(),
    );
    if (Number(r.changes) !== 1) return null;
    const row = db.get<HandoffRow>("SELECT * FROM handoffs WHERE token_hash = ?", sha256(token))!;
    setController(row.vm, "human", "you (handoff link)");
    changed("handoffs");
    return row;
  }

  /** The signed-in app opened a handoff from its notification. */
  function activateHandoff(id: string) {
    const row = db.get<HandoffRow>("SELECT * FROM handoffs WHERE id = ? AND status IN ('pending', 'active')", id);
    if (!row) return null;
    db.run("UPDATE handoffs SET status = 'active', redeemed_at = coalesce(redeemed_at, ?) WHERE id = ?", now(), id);
    setController(row.vm, "human", "you");
    changed("handoffs");
    return row;
  }

  const getHandoff = (id: string) => db.get<HandoffRow>("SELECT * FROM handoffs WHERE id = ?", id);

  function finishHandoff(id: string, note: string | null, actor = "you") {
    const row = getHandoff(id);
    if (!row || !["pending", "active"].includes(row.status)) throw new UserError("Handoff not found or already finished.");
    db.run("UPDATE handoffs SET status = 'done', done_at = ?, note = ? WHERE id = ?", now(), note?.slice(0, 1000) ?? null, id);
    setController(row.vm, "agent", actor);
    log(row.vm, actor, "handoff done", note ?? "");
    changed("handoffs");
  }

  /**
   * The owner closed a request without doing it (stale, or not needed): Claude's wait ends with
   * "dismissed". A desktop the handoff had handed to the owner goes back to Claude, as with Done.
   */
  function dismissHandoff(id: string, actor = "you") {
    const row = getHandoff(id);
    if (!row || !["pending", "active"].includes(row.status)) throw new UserError("Handoff not found or already finished.");
    db.run("UPDATE handoffs SET status = 'dismissed', done_at = ? WHERE id = ?", now(), id);
    if (row.status === "active") setController(row.vm, "agent", actor);
    log(row.vm, actor, "handoff dismissed", row.reason);
    changed("handoffs");
  }

  async function waitHandoff(id: string, waitSeconds: number) {
    const deadline = now() + Math.min(Math.max(waitSeconds, 0), 50) * 1000;
    for (;;) {
      const row = getHandoff(id);
      if (!row) throw new UserError(`Unknown handoff "${id}".`);
      if (["done", "dismissed", "cancelled", "expired"].includes(row.status) || now() >= deadline) return row;
      await onceChanged(deadline - now());
    }
  }

  const activeHandoffs = () => db.all<HandoffRow>("SELECT * FROM handoffs WHERE status IN ('pending', 'active') ORDER BY created_at");

  function viewerOpened(name: string) {
    viewers.set(name, (viewers.get(name) ?? 0) + 1);
    humanLastSeen.set(name, now());
    changed("vms");
  }
  function viewerClosed(name: string) {
    viewers.set(name, Math.max(0, (viewers.get(name) ?? 1) - 1));
    humanLastSeen.set(name, now());
    changed("vms");
  }

  const events = (name: string, limit = 50) =>
    db.all<EventRow>("SELECT * FROM events WHERE vm = ? ORDER BY id DESC LIMIT ?", name, limit);

  function onceChanged(ms: number) {
    return new Promise<void>((res) => {
      const done = () => {
        clearTimeout(t);
        changes.off("change", done);
        res();
      };
      const t = setTimeout(done, Math.max(ms, 0));
      changes.on("change", done);
    });
  }

  // ---- housekeeping -------------------------------------------------------

  async function sweep() {
    const t = now();
    const expired = db.run("UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND created_at < ?", t - APPROVAL_TTL_MS);
    // A handoff itself never expires: Claude's task stays paused until the owner presses Continue or
    // Cancel. Only its link stops working after HANDOFF_LINK_TTL_MS; the signed-in app still opens it.
    if (Number(expired.changes)) changed("approvals");
    // An approved key nobody collected in time is withdrawn, so neither its plaintext nor a live
    // key that no session holds stays in the database.
    for (const a of db.all<ApprovalRow>("SELECT * FROM approvals WHERE issued_key IS NOT NULL AND decided_at < ?", t - APPROVAL_TTL_MS)) {
      db.run("UPDATE keys SET revoked_at = ? WHERE key_hash = ? AND revoked_at IS NULL", t, sha256(a.issued_key!));
      db.run("UPDATE approvals SET issued_key = NULL WHERE id = ?", a.id);
    }

    for (const vm of db.all<VmRow>("SELECT * FROM vms WHERE controller = 'human'")) {
      // A takeover nobody is watching hands itself back.
      if (!viewers.get(vm.name) && t - (humanLastSeen.get(vm.name) ?? 0) > HUMAN_IDLE_RELEASE_MS) setController(vm.name, "agent", "auto (no viewer)");
    }
    if (config.idleStopMinutes > 0) {
      const states = await docker.states().catch(() => new Map());
      for (const vm of db.all<VmRow>("SELECT * FROM vms WHERE controller = 'agent' AND last_active_at < ?", t - config.idleStopMinutes * 60_000)) {
        // Auto-sleep set to "never" on this desktop means it stays up: logins that need a live browser.
        if (vm.auto_sleep_minutes === 0) continue;
        if (states.get(vm.name) === "running" && !viewers.get(vm.name)) {
          await stopVm(vm.name).catch(() => {});
          log(vm.name, "auto", "stopped (idle)");
          changed("vms");
        }
      }
    }
    await autoSleep(t);
    await sweepEgress(t);
  }

  /**
   * Freeze running desktops nobody has used for their auto-sleep time. Still busy = a tool call or
   * file transfer in flight, an open viewer, a human driving or a pending handoff, or real network
   * traffic / CPU since the last sweep (a download, a render).
   */
  async function autoSleep(t: number) {
    const vms = db.all<VmRow>("SELECT * FROM vms").filter((vm) => autoSleepOf(vm) > 0);
    if (!vms.length) return;
    const states = await docker.states().catch(() => new Map());
    for (const vm of vms) {
      if (states.get(vm.name) !== "running") {
        netSeen.delete(vm.name);
        continue;
      }
      const usage = await docker.usage(vm.name).catch(() => null);
      const prev = netSeen.get(vm.name);
      if (usage) netSeen.set(vm.name, usage.netBytes);
      if (usage && ((prev != null && usage.netBytes - prev > BUSY_NET_BYTES) || usage.cpuCores > BUSY_CPU_CORES)) lastWork.set(vm.name, t);
      const idleSince = Math.max(vm.last_active_at, lastWork.get(vm.name) ?? 0, humanLastSeen.get(vm.name) ?? 0);
      if (t - idleSince < autoSleepOf(vm) * 60_000) continue;
      if (vm.controller !== "agent" || viewers.get(vm.name) || inFlight.get(vm.name)) continue;
      if (db.get("SELECT id FROM handoffs WHERE vm = ? AND status IN ('pending', 'active')", vm.name)) continue;
      // A desktop whose pause fails is left alone until the next restart of the server: asking a
      // stuck container again every minute only piles up calls that never return.
      if (sleepFailed.has(vm.name)) continue;
      const asleep = await docker.pause(vm.name).then(() => true, (e) => {
        sleepFailed.add(vm.name);
        console.warn(`[auto-sleep] ${vm.name}:`, e?.message ?? e);
        log(vm.name, "auto", "sleep failed", String(e?.message ?? e), false);
        return false;
      });
      if (!asleep) continue;
      log(vm.name, "auto", "asleep (idle)", `${autoSleepOf(vm)} min`);
      changed("vms");
    }
  }
  setInterval(() => sweep().catch((e) => console.warn("[sweep]", e)), 60_000).unref();

  return {
    changes, getVm, displayName, renameVm, log, track, setAutoSleep, autoSleepOf, setMouse, budget, createVm, listVms, power, resizeVm, setLook, deleteVm, applyProxy, checkEgress, ensureRunning, recordPackages, recordHomes, onBeforeStop, onWake, hold, activity, egressNames, listEgress, saveEgress, deleteEgress,
    listKeys, revokeKey, requestRoot, setRoot, hasSessionAccess, authorize, authorizeNoStart, assertAgentControl, activateHandoff, requestAccess, requestDelete, waitApproval, decideApproval, pendingApprovals,
    setController, holdScreen, requestHuman, peekHandoff, redeemHandoff, getHandoff, finishHandoff, dismissHandoff, waitHandoff, activeHandoffs,
    viewerOpened, viewerClosed, events, sweep,
  };
}

export type Core = ReturnType<typeof createCore>;

const isIp = (s: string) => /^(\d{1,3}\.){3}\d{1,3}$/.test(s) || /^[0-9a-f:]{2,39}$/i.test(s) && s.includes(":");

/**
 * gost v3 config: a local HTTP proxy on 127.0.0.1:3128, chained to the upstream when there is one.
 * With `fallback`, a failed upstream is marked down for a minute and the same request (and the ones
 * after it) go out directly instead.
 */
export function gostConfig(upstream?: string, fallback = false): string {
  const service = { name: "local", addr: "127.0.0.1:3128", handler: { type: "http", ...(upstream ? { chain: "up", ...(fallback ? { retries: 1 } : {}) } : {}) }, listener: { type: "tcp" } };
  if (!upstream) return JSON.stringify({ services: [service] });
  const u = new URL(upstream);
  const type = u.protocol.startsWith("socks") ? "socks5" : "http";
  const auth = u.username ? { auth: { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } } : {};
  const node = { name: "upstream", addr: `${u.hostname}:${u.port || (type === "http" ? 80 : 1080)}`, connector: { type, ...auth }, dialer: { type: "tcp" } };
  const direct = { name: "direct", addr: ":0", connector: { type: "direct" }, dialer: { type: "direct" } };
  const hop = fallback
    ? { name: "hop0", selector: { strategy: "fifo", maxFails: 1, failTimeout: "60s" }, nodes: [node, direct] }
    : { name: "hop0", nodes: [node] };
  return JSON.stringify({ services: [service], chains: [{ name: "up", hops: [hop] }] });
}
