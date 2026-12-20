// Everything that touches the Docker Engine API. Desktops are plain containers
// with a named volume for /home; the control plane never needs a network path
// into them — exec streams carry shell commands, files, VNC and CDP alike.
import Docker from "dockerode";
import { createHash, randomBytes } from "node:crypto";
import { Duplex, PassThrough, Readable } from "node:stream";
import { SIZES, type Config } from "./config.ts";
import { parseUpgradable, shortId, staleImage } from "./patching-rules.ts";
import { dirEntries, tar } from "./tar.ts";

/** Claude's shell user and home. The screen and Chromium belong to `desk`. */
/** How the desktop presents itself: screen size, time zone and the browser's language (unset: 1280x800, UTC, en-US). */
export type Look = { screen?: string | null; timezone?: string | null; language?: string | null };

export const HOME = "/home/tandesk";

/** Who a command runs as: Claude's shell, the screen owner, or root. */
export type RunAs = "agent" | "desk" | "root";
const USERS: Record<RunAs, { user: string; home: string; env: string[] }> = {
  agent: { user: "tandesk", home: HOME, env: ["DISPLAY=:1", `XAUTHORITY=${HOME}/.Xauthority`] },
  desk: { user: "desk", home: "/home/desk", env: ["DISPLAY=:1", "XAUTHORITY=/home/desk/.Xauthority"] },
  root: { user: "root", home: "/root", env: [] },
};
const LABEL = "tandesk.vm";

export type VmState = "running" | "paused" | "stopped" | "missing" | "starting";
/** `truncated`: stdout or stderr was longer than `maxBytes` and only its end was kept. */
export type ExecResult = { stdout: Buffer; stderr: Buffer; exitCode: number; truncated: boolean };
export type ExecOptions = { as?: RunAs; cwd?: string; env?: string[]; timeoutSeconds?: number; stdin?: Buffer; maxBytes?: number };
/** Where copies made for the screen user live (browser uploads); /home/desk is its alone. */
const SCREEN_COPIES = "/home/desk/.tandesk-uploads";

/**
 * Runs as `desk` before a bridge connects (see `bridge`): refuses when a listening socket on the
 * port belongs to Claude's user. Where /proc doesn't show socket owners, it lets the pipe through.
 */
const BRIDGE = `p=$(printf '%04X' "$1"); u=$(id -u tandesk)
if cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v p="$p" -v u="$u" '$4 == "0A" && substr($2, length($2) - 3) == p && $8 == u { f = 1 } END { exit !f }'; then
  echo "port $1 is held by Claude's user" >&2; exit 1
fi
exec socat - "TCP:127.0.0.1:$1"`;

/** What `exec` keeps of each output stream unless told otherwise. */
const EXEC_MAX_BYTES = 16 * 1024 * 1024;
/** The largest file `getFile` returns; bigger ones go through `fileStream`. */
export const FILE_READ_MAX_BYTES = 8 * 1024 * 1024;

/** A command with no time limit of its own still gets this many seconds to finish. */
const EXEC_DEFAULT_SECONDS = 120;

/**
 * Give up on a Docker call that never answers. A container can get stuck below Docker (a pause
 * that never completes, say): every call into it then hangs, and the caller has to hear about it.
 * The call itself is left to finish or fail on its own.
 */
export function within<T>(seconds: number, what: string, call: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no answer after ${seconds} s. The desktop may be stuck; restart it, or remove its container on the host.`)), seconds * 1000);
  });
  call.catch(() => {}); // whatever it does after we gave up is nobody's to handle
  return Promise.race([call, late]).finally(() => clearTimeout(timer));
}

/** Collects a stream's output but keeps only its last `max` bytes, where errors usually are. */
export function tailBuffer(max: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  let cut = false;
  return {
    push(b: Buffer) {
      chunks.push(b);
      size += b.length;
      while (chunks.length > 1 && size - chunks[0].length >= max) {
        size -= chunks.shift()!.length;
        cut = true;
      }
    },
    end(): { data: Buffer; cut: boolean } {
      const all = Buffer.concat(chunks);
      return all.length > max ? { data: all.subarray(all.length - max), cut: true } : { data: all, cut };
    },
  };
}

/**
 * Where a desktop's /home lives. All but "volume" are plain files under DESKTOP_STORAGE_DIR, so the
 * whole state can move to another machine: `disk` is a quota-capped ext4 image, `dir` a directory,
 * `volume` the Docker named volume of desktops made before either existed.
 */
export type HomeKind = "disk" | "dir" | "volume";

export type ImageStatus = { state: "unknown" | "building" | "ready" | "error"; tag?: string; detail?: string };

export function createDocker(config: Config) {
  const docker = new Docker(); // honours DOCKER_HOST, else /var/run/docker.sock
  const containerName = (vm: string) => `tandesk-${vm}`;
  const volumeName = (vm: string) => `tandesk-home-${vm}`;
  const container = (vm: string) => docker.getContainer(containerName(vm));

  const image: ImageStatus = { state: "unknown" };
  let building: Promise<string> | null = null;
  /** A refresh (rebuild under the same tag) in progress; the tag keeps serving the old image meanwhile. */
  let refreshing: Promise<unknown> | null = null;
  let localTag: { tag: string; entries: ReturnType<typeof dirEntries> } | null = null;

  /**
   * The desktop image tag, building (or pulling) it when it doesn't exist. Checked on every call,
   * not remembered: host cleanup jobs (Coolify's 6-hourly `docker rmi` of unused images,
   * `docker image prune -a`) may have removed it since.
   */
  async function ensureImage(): Promise<string> {
    if (config.desktopImage) {
      const tag = config.desktopImage;
      try {
        if (!(await imageExists(tag))) {
          image.state = "building";
          image.detail = `pulling ${tag}`;
          const stream = await docker.pull(tag);
          await new Promise((res, rej) => docker.modem.followProgress(stream, (err) => (err ? rej(err) : res(null))));
        }
        Object.assign(image, { state: "ready", tag, detail: undefined });
        await keepImage(tag);
        return tag;
      } catch (err: any) {
        // Private registry or offline: fall back to building from the bundled context.
        console.warn(`[docker] can't pull ${tag} (${err?.message ?? err}); building locally instead`);
      }
    }
    if (!localTag) {
      const entries = dirEntries(config.desktopContext);
      const hash = createHash("sha256");
      for (const e of entries) hash.update(e.name).update("\0").update(e.data);
      localTag = { tag: `tandesk-desktop:${hash.digest("hex").slice(0, 12)}`, entries };
    }
    const { tag, entries } = localTag;
    if (!building && (await imageExists(tag))) {
      Object.assign(image, { state: "ready", tag, detail: undefined });
      await keepImage(tag);
      return tag;
    }
    building ??= (async () => {
      await refreshing?.catch(() => {}); // never two builds at once
      Object.assign(image, { state: "building", tag, detail: "starting build" });
      console.log(`[docker] building ${tag} (first boot takes a few minutes)`);
      const stream = await docker.buildImage(Readable.from([tar(entries)]), { t: tag, labels: { "tandesk.image": "desktop" } });
      await new Promise<void>((res, rej) =>
        docker.modem.followProgress(
          stream,
          (err, out: { error?: string }[]) => {
            const failed = err?.message ?? out.find((o) => o.error)?.error;
            failed ? rej(new Error(failed)) : res();
          },
          (ev: { stream?: string }) => {
            const line = ev.stream?.trim();
            if (line?.startsWith("Step ")) image.detail = line;
          },
        ),
      );
      Object.assign(image, { state: "ready", detail: undefined });
      console.log(`[docker] built ${tag}`);
      await keepImage(tag);
      return tag;
    })()
      .catch((err) => {
        Object.assign(image, { state: "error", detail: String(err.message ?? err) });
        throw err;
      })
      .finally(() => (building = null));
    return building;
  }

  /** Run a short-lived container to completion and return its output. Killed after `seconds`. */
  async function runCapture(tag: string, script: string, seconds: number): Promise<{ code: number; out: string }> {
    await ensureNetwork(); // apt needs the internet; the desktops' network has it
    const c = await docker.createContainer({
      Image: tag,
      Entrypoint: ["sh", "-c", script],
      User: "root",
      Tty: true,
      Labels: { "tandesk.helper": "apt" },
      HostConfig: { NetworkMode: config.vmNetwork, Memory: 1024 ** 3, NanoCpus: 1e9, RestartPolicy: { Name: "no" } },
    });
    try {
      await c.start();
      const timer = setTimeout(() => c.kill().catch(() => {}), seconds * 1000);
      const { StatusCode } = await c.wait().finally(() => clearTimeout(timer));
      return { code: StatusCode, out: (await c.logs({ stdout: true, stderr: true })).toString() };
    } finally {
      await c.remove({ force: true }).catch(() => {});
    }
  }

  /** Packages apt would upgrade in the image (throwaway container; the image itself is untouched). */
  async function upgradable(tag: string): Promise<string[]> {
    const { code, out } = await runCapture(tag, "export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get -s upgrade", 600);
    if (code !== 0) throw new Error(`apt check failed (${code}): ${out.slice(-300)}`);
    return parseUpgradable(out);
  }

  /**
   * Bring the desktop image up to date under its current tag. With DESKTOP_IMAGE that is a pull; a
   * locally built image is rebuilt (pull + no cache) only when apt reports upgrades in it. A failed
   * build leaves the old image in place: the tag moves only when the build succeeds. The pin follows
   * the new image id. New desktops use it at once; existing ones move via `outdated`.
   */
  function refreshImage(): Promise<{ updated: boolean; packages: string[]; from?: string; to?: string; skipped?: string }> {
    if (refreshing || building) return Promise.resolve({ updated: false, packages: [], skipped: "an image build is already running" });
    const run = (async () => {
      const tag = image.state === "ready" ? image.tag : undefined;
      const from = tag ? await imageId(tag) : null;
      if (!tag || !from) return { updated: false, packages: [], skipped: "no desktop image yet" };
      let packages: string[] = [];
      if (config.desktopImage && tag === config.desktopImage) {
        const stream = await docker.pull(tag);
        await new Promise((res, rej) => docker.modem.followProgress(stream, (err) => (err ? rej(err) : res(null))));
      } else {
        packages = await upgradable(tag);
        if (!packages.length) return { updated: false, packages };
        console.log(`[docker] ${packages.length} package upgrades in ${tag}; rebuilding it`);
        const entries = localTag?.tag === tag ? localTag.entries : dirEntries(config.desktopContext);
        const opts = { t: tag, nocache: true, pull: true, labels: { "tandesk.image": "desktop" } };
        const stream = await docker.buildImage(Readable.from([tar(entries)]), opts);
        await new Promise<void>((res, rej) =>
          docker.modem.followProgress(stream, (err, out: { error?: string }[]) => {
            const failed = err?.message ?? out.find((o) => o.error)?.error;
            failed ? rej(new Error(failed)) : res();
          }),
        );
      }
      const to = await imageId(tag);
      if (!to) throw new Error(`${tag} is gone after the refresh`);
      await keepImage(tag);
      return { updated: to !== from, packages, from, to };
    })().finally(() => (refreshing = null));
    refreshing = run;
    return run;
  }

  /**
   * Pin the current desktop image with a created-but-never-started container, so cleanup jobs
   * that remove images no container uses leave it alone. Older images lose their pin and get
   * cleaned up once no desktop uses them. Compared by image id, not tag name: the tag moves when
   * the image is refreshed under the same name.
   */
  const KEEP = "tandesk-image-keep";
  async function keepImage(tag: string) {
    try {
      const want = await imageId(tag);
      const info = await docker.getContainer(KEEP).inspect().catch((e) => (e?.statusCode === 404 ? null : Promise.reject(e)));
      if (info && want && info.Image === want) return;
      if (info) await docker.getContainer(KEEP).remove({ force: true });
      await docker.createContainer({
        name: KEEP,
        Image: tag,
        Entrypoint: ["true"],
        Labels: { "tandesk.keep": "desktop-image" },
        HostConfig: { NetworkMode: "none", RestartPolicy: { Name: "no" } },
      });
    } catch (err: any) {
      console.warn(`[docker] pinning ${tag}:`, err?.message ?? err);
    }
  }

  /** The id behind a tag, or null when there is no such image. */
  async function imageId(tag: string): Promise<string | null> {
    try {
      return (await docker.getImage(tag).inspect()).Id;
    } catch {
      return null;
    }
  }

  async function imageExists(tag: string) {
    try {
      await docker.getImage(tag).inspect();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The desktops' network, with VM_NETWORK_SUBNET when set. A network on another subnet is replaced
   * once no desktop is running on it; stopped desktops are reattached on their next start.
   */
  let subnetWarned = false;
  async function ensureNetwork() {
    const existing = (await docker.listNetworks({ filters: { name: [config.vmNetwork] } })).find((n) => n.Name === config.vmNetwork);
    if (existing) {
      const subnets = (existing.IPAM?.Config ?? []).map((c) => c.Subnet);
      if (!config.vmSubnet || subnets.includes(config.vmSubnet)) return;
      const net = docker.getNetwork(existing.Id);
      const attached = Object.keys((await net.inspect()).Containers ?? {}).length;
      if (attached) {
        if (!subnetWarned) console.warn(`[docker] ${config.vmNetwork} is on ${subnets.join(", ") || "?"}, not VM_NETWORK_SUBNET=${config.vmSubnet}; it switches once no desktop is running`);
        subnetWarned = true;
        return;
      }
      console.log(`[docker] recreating ${config.vmNetwork} on ${config.vmSubnet} (was ${subnets.join(", ") || "?"})`);
      await net.remove();
    }
    // ICC off: desktops reach the internet but not each other.
    await docker.createNetwork({
      Name: config.vmNetwork,
      Driver: "bridge",
      Labels: { "tandesk.network": "vms" },
      Options: { "com.docker.network.bridge.enable_icc": "false" },
      ...(config.vmSubnet ? { IPAM: { Driver: "default", Config: [{ Subnet: config.vmSubnet, ...(config.vmGateway ? { Gateway: config.vmGateway } : {}) }] } } : {}),
    });
    subnetWarned = false;
  }

  /** CPUs and memory of the Docker host (the VM on Docker Desktop), for the resource budget. */
  let host: { cpus: number; memoryBytes: number } | null = null;
  async function hostResources() {
    if (!host) {
      const info = await docker.info();
      host = { cpus: info.NCPU, memoryBytes: info.MemTotal };
    }
    return host;
  }

  const diskDir = (vm: string) => `${config.storageDir}/mnt/${vm}`;
  const diskImage = (vm: string) => `${config.storageDir}/img/${vm}.img`;
  const homeDir = (vm: string) => `${config.storageDir}/home/${vm}`;

  /**
   * Home quota: /home lives on a sparse ext4 image of DESKTOP_DISK_GB, loop-mounted on the host by a
   * short-lived privileged helper (Docker's local volume driver can't loop-mount). The first mount
   * is seeded from the image's /home. Idempotent; runs before every start because a host reboot
   * drops the mount. The empty mountpoint is made immutable, so nothing lands on the host disk if
   * the image isn't mounted.
   */
  async function ensureHomeDisk(vm: string, tag?: string) {
    const image = tag ?? (await ensureImage());
    const script = `set -e
img=${diskImage(vm)}; mnt=${diskDir(vm)}
mkdir -p "$(dirname "$img")" "$mnt"
if mountpoint -q "$mnt"; then exit 0; fi
chattr -i "$mnt" 2>/dev/null || true
if [ ! -f "$img" ]; then truncate -s ${config.diskGb || 10}G "$img"; mkfs.ext4 -q -F -m 0 "$img"; fi
chattr +i "$mnt" 2>/dev/null || true
mount -o loop "$img" "$mnt"
if [ ! -e "$mnt/.tandesk-seeded" ]; then cp -a /home/. "$mnt/" && rm -rf "$mnt/lost+found" && touch "$mnt/.tandesk-seeded"; fi`;
    await runHelper(image, script).catch((err) => {
      // When every loop device is taken, the kernel makes a new one for this mount, but its
      // /dev node only exists in a container started afterwards. So the second try finds it.
      if (!/loop device/.test(String(err?.message))) throw err;
      return runHelper(image, script);
    });
  }

  /** A plain directory /home (no quota), seeded from the image's /home on first use. */
  async function ensureHomeDir(vm: string, tag?: string) {
    const script = `set -e
dir=${homeDir(vm)}
mkdir -p "$dir"
if [ ! -e "$dir/.tandesk-seeded" ]; then cp -a /home/. "$dir/" && touch "$dir/.tandesk-seeded"; fi`;
    await runHelper(tag ?? (await ensureImage()), script);
  }

  async function ensureHome(vm: string, kind: HomeKind, tag?: string) {
    if (kind === "disk") await ensureHomeDisk(vm, tag);
    else if (kind === "dir") await ensureHomeDir(vm, tag);
  }

  /** Removes whichever /home the desktop had; a no-op for the kinds it didn't use. `strict`: throw if any of it is left. */
  async function removeHome(vm: string, strict = false) {
    const script = `mnt=${diskDir(vm)}; img=${diskImage(vm)}; dir=${homeDir(vm)}
if [ -e "$mnt" ]; then umount "$mnt" 2>/dev/null || true; chattr -i "$mnt" 2>/dev/null || true; rmdir "$mnt" 2>/dev/null || true; fi
rm -f "$img"; rm -rf "$dir"
for p in "$mnt" "$img" "$dir"; do if [ -e "$p" ]; then echo "still there: $p"; exit 1; fi; done`;
    await runHelper(await ensureImage(), script).catch((e) => {
      if (strict) throw e;
      console.warn(`[docker] removing home of ${vm}:`, e.message);
    });
  }

  async function runHelper(image: string, script: string) {
    const c = await docker.createContainer({
      Image: image,
      Entrypoint: ["sh", "-c", script],
      User: "root",
      Labels: { "tandesk.helper": "disk" },
      HostConfig: {
        Privileged: true,
        NetworkMode: "none",
        Mounts: [{ Type: "bind", Source: config.storageDir, Target: config.storageDir, BindOptions: { Propagation: "rshared", CreateMountpoint: true } as any }],
      },
    });
    try {
      await c.start();
      const { StatusCode } = await c.wait();
      if (StatusCode !== 0) {
        const logs = (await c.logs({ stdout: true, stderr: true })).toString().slice(-500);
        throw new Error(`disk helper failed (${StatusCode}): ${logs}`);
      }
    } finally {
      await c.remove({ force: true }).catch(() => {});
    }
  }

  /** Where an existing desktop container keeps /home. */
  async function homeKindOf(vm: string): Promise<HomeKind> {
    const m = (await inspect(vm)).Mounts.find((m) => m.Destination === "/home");
    if (m?.Type === "bind") return m.Source === homeDir(vm) ? "dir" : "disk";
    return "volume";
  }

  /** The home a desktop that has no container (or a new one) gets: whatever it had, else the default. */
  async function homeKindFor(vm: string, recorded: HomeKind | null): Promise<HomeKind> {
    if (recorded) return recorded;
    // Desktops from before the kind was recorded: their volume if there is one, else a quota disk.
    if (await docker.getVolume(volumeName(vm)).inspect().then(() => true, () => false)) return "volume";
    return config.diskGb > 0 ? "disk" : "dir";
  }

  /** Bytes in the container's own writable layer: packages installed with apt and the like. */
  async function systemDiskBytes(vm: string): Promise<number> {
    const c = container(vm) as unknown as { inspect(o: { size: boolean }): Promise<{ SizeRw?: number }> };
    const info = await within(60, `reading the disk use of "${vm}"`, c.inspect({ size: true }));
    return info.SizeRw ?? 0;
  }

  /**
   * Create and start a desktop's container. Also recreates one that is gone (host cleanup, a new
   * machine with the state copied over): /home lives outside the container, so it comes back with
   * the files and logins; the caller reinstalls recorded packages.
   */
  async function create(vm: string, size: string, home: HomeKind, look: Look = {}) {
    const tag = await ensureImage();
    await ensureNetwork();
    await ensureHome(vm, home, tag);
    const s = SIZES[size] ?? SIZES.medium;
    const mounts = {
      disk: { Type: "bind" as const, Source: diskDir(vm), Target: "/home" },
      dir: { Type: "bind" as const, Source: homeDir(vm), Target: "/home" },
      volume: { Type: "volume" as const, Source: volumeName(vm), Target: "/home" },
    };
    const c = await docker.createContainer({
      name: containerName(vm),
      Image: tag,
      Hostname: vm,
      Labels: { [LABEL]: vm },
      Env: [`SCREEN=${look.screen ?? "1280x800"}`, ...(look.timezone ? [`TZ=${look.timezone}`] : []), ...(look.language ? [`TANDESK_LANG=${look.language}`] : [])],
      HostConfig: {
        // NET_ADMIN lets the desktop's own root set its firewall at boot (Claude's user has no root).
        CapAdd: ["NET_ADMIN"],
        // Nothing in a desktop needs a setuid binary, so none can hand its user more rights:
        // not one Claude had install_apps add, and not one with a bug.
        SecurityOpt: ["no-new-privileges"],
        ...(config.desktopRuntime ? { Runtime: config.desktopRuntime } : {}),
        Memory: s.memoryMb * 1024 * 1024,
        MemorySwap: s.memoryMb * 1024 * 1024, // no swap beyond the memory limit
        NanoCpus: s.cpus * 1e9,
        ShmSize: 1024 * 1024 * 1024,
        PidsLimit: 4096,
        // No auto-restart: after a host reboot desktops start on first use, through the budget
        // check, never all at once.
        RestartPolicy: { Name: "no" },
        NetworkMode: config.vmNetwork,
        Mounts: [mounts[home]],
      },
    });
    await c.start();
  }

  /** New memory and CPU limits for an existing container, in place: it keeps running. */
  async function resize(vm: string, size: string) {
    const s = SIZES[size] ?? SIZES.medium;
    await within(30, `resizing "${vm}"`, container(vm).update({ Memory: s.memoryMb * 1024 * 1024, MemorySwap: s.memoryMb * 1024 * 1024, NanoCpus: s.cpus * 1e9 }));
  }

  /** A container stuck in a pause does not answer an inspect either (seen under gVisor), hence the deadline. */
  const inspect = (vm: string) => within(30, `reading the state of "${vm}"`, container(vm).inspect());

  async function state(vm: string): Promise<VmState> {
    try {
      const info = await inspect(vm);
      return info.State.Paused ? "paused" : info.State.Running ? "running" : "stopped";
    } catch (err: any) {
      if (err?.statusCode === 404) return "missing";
      throw err;
    }
  }

  async function states(): Promise<Map<string, VmState>> {
    const list = await docker.listContainers({ all: true, filters: { label: [LABEL] } });
    return new Map(list.map((c) => [c.Labels[LABEL], c.State === "paused" ? "paused" : c.State === "running" ? "running" : "stopped"]));
  }

  /** The image a desktop's container was made from: present as long as the container is. */
  const imageOf = async (vm: string) => (await inspect(vm)).Config.Image;

  async function start(vm: string) {
    await ensureNetwork();
    await ensureHome(vm, await homeKindOf(vm), await imageOf(vm));
    await container(vm).start();
  }

  /**
   * Why a stopped desktop's container should be rebuilt before it starts, or null: it was made for
   * another runtime (DESKTOP_RUNTIME changed), its network was replaced (new subnet), or the
   * desktop image behind the current tag is a newer one (refreshed, or the tag was rebuilt).
   * An image that is missing or being built is not a reason: the desktop starts on what it has.
   */
  async function outdated(vm: string): Promise<string | null> {
    const info = await inspect(vm);
    const runtime = config.desktopRuntime || "runc";
    if ((info.HostConfig.Runtime || "runc") !== runtime) return `runtime ${info.HostConfig.Runtime || "runc"} → ${runtime}`;
    const nets = Object.values(info.NetworkSettings.Networks ?? {}).map((n: any) => n.NetworkID).filter(Boolean);
    for (const id of nets) if (!(await docker.getNetwork(id).inspect().then(() => true, () => false))) return "its network was replaced";
    if (image.state === "ready" && image.tag) {
      const current = await imageId(image.tag);
      if (staleImage(info.Image, current)) return `image ${shortId(info.Image)} → ${shortId(current!)}`;
    }
    return null;
  }

  /** Remove only the container; /home stays for the rebuild. */
  const removeContainer = (vm: string) => container(vm).remove({ force: true });
  /**
   * One stats sample: total network bytes in + out since the container started, and CPU in cores
   * averaged over Docker's ~1 s sampling window. Used to keep busy desktops awake.
   */
  async function usage(vm: string): Promise<{ netBytes: number; cpuCores: number }> {
    const s: any = await within(30, `reading the load of "${vm}"`, container(vm).stats({ stream: false }));
    const netBytes = Object.values(s.networks ?? {}).reduce((n: number, i: any) => n + (i.rx_bytes ?? 0) + (i.tx_bytes ?? 0), 0);
    const cpu = (s.cpu_stats?.cpu_usage?.total_usage ?? 0) - (s.precpu_stats?.cpu_usage?.total_usage ?? 0);
    const sys = (s.cpu_stats?.system_cpu_usage ?? 0) - (s.precpu_stats?.system_cpu_usage ?? 0);
    const cores = s.cpu_stats?.online_cpus ?? 1;
    return { netBytes, cpuCores: sys > 0 && cpu > 0 ? (cpu / sys) * cores : 0 };
  }

  /** Sleep: freeze every process in place (memory stays reserved); wake resumes instantly. */
  const pause = (vm: string) => within(60, `putting "${vm}" to sleep`, container(vm).pause());
  const unpause = (vm: string) => within(60, `waking "${vm}"`, container(vm).unpause());
  async function stop(vm: string) {
    if ((await state(vm)) === "paused") await unpause(vm);
    await within(90, `stopping "${vm}"`, container(vm).stop({ t: 10 }));
  }
  async function restart(vm: string) {
    if ((await state(vm)) === "paused") await unpause(vm);
    await ensureHome(vm, await homeKindOf(vm), await imageOf(vm));
    await container(vm).restart({ t: 10 });
  }

  /** Container, home and volume. `strict`: throw if the home can't be removed (a new desktop of this name is next). */
  async function remove(vm: string, strict = false) {
    await within(90, `removing "${vm}"`, container(vm).remove({ force: true }).catch((e) => e?.statusCode === 404 || Promise.reject(e)));
    await removeHome(vm, strict); // also when the container was already gone
    await docker.getVolume(volumeName(vm)).remove().catch((e) => e?.statusCode === 404 || Promise.reject(e));
  }

  /**
   * Run a command to completion. Each of stdout and stderr keeps its last `maxBytes` (16 MB unless
   * set): a command that prints without end must not take the server's memory with it. Without
   * `timeoutSeconds` the command gets EXEC_DEFAULT_SECONDS.
   */
  function exec(vm: string, cmd: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    // `timeout` ends a slow command inside the desktop; `within` is for a desktop that doesn't answer.
    return within((opts.timeoutSeconds ?? EXEC_DEFAULT_SECONDS) + 20, `"${vm}" is not responding`, run(vm, cmd, opts));
  }

  async function run(vm: string, cmd: string[], opts: ExecOptions): Promise<ExecResult> {
    const full = opts.timeoutSeconds ? ["timeout", "-k", "5", String(opts.timeoutSeconds), ...cmd] : cmd;
    const u = USERS[opts.as ?? "agent"];
    const ex = await container(vm).exec({
      Cmd: full,
      User: u.user,
      WorkingDir: opts.cwd ?? u.home,
      Env: [`HOME=${u.home}`, `USER=${u.user}`, ...u.env, ...(opts.env ?? [])],
      AttachStdout: true,
      AttachStderr: true,
      AttachStdin: !!opts.stdin,
      Tty: false,
    });
    const stream = (await ex.start({ hijack: true, stdin: !!opts.stdin })) as Duplex;
    const out = tailBuffer(opts.maxBytes ?? EXEC_MAX_BYTES);
    const err = tailBuffer(opts.maxBytes ?? EXEC_MAX_BYTES);
    const stdout = new PassThrough().on("data", (b) => out.push(b));
    const stderr = new PassThrough().on("data", (b) => err.push(b));
    docker.modem.demuxStream(stream, stdout, stderr);
    if (opts.stdin) stream.end(opts.stdin);
    await new Promise<void>((res, rej) => {
      stream.on("end", res).on("close", res).on("error", rej);
    });
    const info = await ex.inspect();
    const [o, e] = [out.end(), err.end()];
    return { stdout: o.data, stderr: e.data, exitCode: info.ExitCode ?? -1, truncated: o.cut || e.cut };
  }

  /**
   * A raw byte pipe to a loopback TCP port inside the desktop (VNC, CDP), opened as `desk`. Refused
   * while a program of Claude's user listens on that port: with Chromium or Xvnc down, it could take
   * the port and get what the control plane sends there, like the keys a person types in a handoff.
   */
  async function bridge(vm: string, port: number): Promise<Duplex> {
    const ex = await container(vm).exec({
      Cmd: ["sh", "-c", BRIDGE, "sh", String(port)],
      User: "desk",
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });
    const socket = (await ex.start({ hijack: true, stdin: true })) as Duplex;
    const fromVm = new PassThrough();
    const errors = new PassThrough().on("data", (b: Buffer) => /held by/.test(String(b)) && console.warn(`[bridge] ${vm}: ${String(b).trim()}`));
    docker.modem.demuxStream(socket, fromVm, errors);
    socket.on("end", () => fromVm.end()).on("close", () => fromVm.end());
    return new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        socket.write(chunk, cb);
      },
      final(cb) {
        socket.end();
        cb();
      },
      destroy(err, cb) {
        socket.destroy();
        cb(err);
      },
      construct(cb) {
        fromVm.on("data", (b) => this.push(b));
        fromVm.on("end", () => this.push(null));
        cb();
      },
    });
  }

  /** Write a file as `as` (Claude's user by default), so permissions apply as they would to its shell. */
  async function putFile(vm: string, path: string, data: Buffer, mode = 0o644, as: RunAs = "agent") {
    const r = await exec(vm, ["sh", "-c", 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1" && chmod "$2" "$1"', "sh", path, mode.toString(8)], { as, stdin: data, timeoutSeconds: 600 });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString().trim() || `cannot write ${path}`);
  }

  /** A whole file in memory, so only up to FILE_READ_MAX_BYTES: one byte more is read to notice a bigger one. */
  async function getFile(vm: string, path: string, as: RunAs = "agent"): Promise<Buffer> {
    const r = await exec(vm, ["head", "-c", String(FILE_READ_MAX_BYTES + 1), "--", path], { as, maxBytes: FILE_READ_MAX_BYTES + 1 });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString().trim() || `cannot read ${path}`);
    if (r.stdout.length > FILE_READ_MAX_BYTES) throw new Error(`${path} is larger than ${FILE_READ_MAX_BYTES / 1024 ** 2} MB; use file_link to download it, or exec (head, tail, grep) to read part of it`);
    return r.stdout;
  }

  /**
   * Stream an upload into a file as `as` without holding it in memory. It lands under a temporary
   * name and takes the real one only when all of it arrived, so a broken upload leaves nothing
   * half-written behind. Returns the bytes written.
   */
  async function putStream(vm: string, path: string, source: Readable, mode = 0o644, as: RunAs = "agent"): Promise<number> {
    // Listen before the first await: a source can fail while the exec starts (fileStream does, for a
    // missing file), and an error event nobody listens to would take the server down.
    let sourceError: Error | undefined;
    source.on("error", (e) => (sourceError ??= e));
    const part = `${path}.part-${randomBytes(4).toString("hex")}`;
    const ex = await container(vm).exec({
      Cmd: ["sh", "-c", 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', "sh", part],
      User: USERS[as].user,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });
    const stream = (await ex.start({ hijack: true, stdin: true })) as Duplex;
    const err = tailBuffer(4096);
    docker.modem.demuxStream(stream, new PassThrough().resume(), new PassThrough().on("data", (b) => err.push(b)));
    let bytes = 0;
    try {
      await new Promise<void>((res, rej) => {
        const fail = (e: Error) => {
          stream.destroy();
          rej(e);
        };
        if (source.destroyed) return fail(sourceError ?? new Error(`nothing to write to ${path}`));
        stream.on("end", res).on("close", res).on("error", rej);
        source.on("data", (b: Buffer) => (bytes += b.length));
        source.on("error", fail);
        source.pipe(stream);
      });
      if ((await ex.inspect()).ExitCode !== 0) throw new Error(err.end().data.toString().trim() || `cannot write ${path}`);
      const r = await exec(vm, ["sh", "-c", 'chmod "$3" "$1" && mv -f -- "$1" "$2"', "sh", part, path, mode.toString(8)], { as, timeoutSeconds: 60 });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString().trim() || `cannot write ${path}`);
      return bytes;
    } catch (e) {
      await exec(vm, ["rm", "-f", "--", part], { as, timeoutSeconds: 30 }).catch(() => {});
      throw e;
    }
  }

  /**
   * Stream a regular file out of the desktop without buffering it (large downloads, copies). The
   * stream fails if the file can't be read, so a missing file never passes for an empty one.
   */
  async function fileStream(vm: string, path: string, as: RunAs = "agent"): Promise<Readable> {
    const ex = await container(vm).exec({
      Cmd: ["sh", "-c", '[ -f "$1" ] || { echo "not a file, or no access" >&2; exit 1; }; exec cat -- "$1"', "sh", path],
      User: USERS[as].user,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });
    const stream = (await ex.start({ hijack: true, stdin: false })) as Duplex;
    const out = new PassThrough();
    const err = tailBuffer(4096);
    docker.modem.demuxStream(stream, out, new PassThrough().on("data", (b) => err.push(b)));
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      ex.inspect().then(
        (info) => (info.ExitCode === 0 ? out.end() : out.destroy(new Error(`cannot read ${path}: ${err.end().data.toString().trim()}`))),
        (e) => out.destroy(e),
      );
    };
    stream.on("end", end).on("close", end).on("error", (e) => out.destroy(e));
    // A reader that stops early (a cancelled download) stops the cat inside the desktop too.
    out.on("close", () => stream.destroy());
    return out;
  }

  /**
   * Copies files for the screen user to open: each is read now with `from`'s permissions and written
   * as the screen user, under its own name, into a fresh folder only the screen user can open.
   * Returns the copies' paths in order. Copies older than a day are removed first.
   */
  async function copyToScreen(vm: string, files: string[], from: RunAs): Promise<string[]> {
    const dir = `${SCREEN_COPIES}/${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    const prep = 'mkdir -p -m 700 "$1" && find "$1" -mindepth 1 -maxdepth 1 -mmin +1440 -exec rm -rf -- {} +';
    await exec(vm, ["sh", "-c", prep, "sh", SCREEN_COPIES], { as: "desk", timeoutSeconds: 60 });
    const copies: string[] = [];
    for (const [i, f] of files.entries()) {
      const to = `${dir}/${i + 1}/${f.split("/").pop() || "file"}`;
      const source = await fileStream(vm, f, from);
      await putStream(vm, to, source, 0o600, "desk").finally(() => source.destroy());
      copies.push(to);
    }
    return copies;
  }

  return { docker, image, refreshImage, homeKindFor, homeKindOf, outdated, removeContainer, resize, pause, unpause, usage, hostResources, systemDiskBytes, ensureImage, ensureNetwork, create, state, states, start, stop, restart, remove, exec, bridge, putFile, putStream, getFile, fileStream, copyToScreen };
}

export type DockerApi = ReturnType<typeof createDocker>;
