// The pure decisions behind keeping desktops patched: what is outdated, what is due, what may run
// now. No Docker, no clock, no database, so they are unit-tested directly.

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** After a failed image check or refresh, try again after this long instead of waiting a full period. */
export const RETRY_AFTER_FAILURE = HOUR;
/** Chromium is only restarted for a patch once its desktop has been quiet this long. */
export const CHROMIUM_QUIET_MS = 5 * 60_000;
/** An open handoff holds back the Chromium restart this long. Handoffs never expire, patches can't wait forever. */
export const HANDOFF_HOLD_MS = DAY;

export const shortId = (id: string) => id.replace(/^sha256:/, "").slice(0, 12);

/** A container's image is stale when the tag now points at another image. Unknown current id = not stale. */
export function staleImage(containerImageId: string, currentId: string | null | undefined): boolean {
  return !!currentId && containerImageId !== currentId;
}

/** Package names from `apt-get -s upgrade` ("Inst libbrotli1 [old] (new suite [arch])"). */
export function parseUpgradable(output: string): string[] {
  return [...output.matchAll(/^Inst (\S+)/gm)].map((m) => m[1]);
}

/** Is a periodic job due? `hours` of 0 turns it off; a failed last attempt is retried sooner. */
export function jobDue(lastAt: number | null | undefined, hours: number, now: number, lastFailed = false): boolean {
  if (!(hours > 0)) return false;
  if (lastAt == null) return true;
  return now - lastAt >= (lastFailed ? Math.min(RETRY_AFTER_FAILURE, hours * HOUR) : hours * HOUR);
}

export type Activity = {
  inFlight: number;
  controller: "agent" | "human";
  viewers: number;
  /** When the newest open handoff was asked for or opened by the human; null when none is open. */
  handoffAt: number | null;
};

/**
 * Why a desktop must not be touched right now, or null. Used for patching and the Chromium restart.
 * An open handoff is no reason: installing packages leaves the running browser and its pages alone.
 */
export function busyReason(a: Activity): string | null {
  if (a.inFlight > 0) return "a tool call is running";
  if (a.controller === "human") return "a human is driving";
  if (a.viewers > 0) return "someone is watching";
  return null;
}

/**
 * Restart Chromium only when it is idle: nobody driving and quiet for a while. A recent handoff also
 * waits, since a restart can lose a half-finished sign-in page; an old one no longer does.
 */
export function mayRestartChromium(a: Activity, lastActiveAt: number, now: number): boolean {
  if (a.handoffAt !== null && now - a.handoffAt < HANDOFF_HOLD_MS) return false;
  return busyReason(a) === null && now - lastActiveAt >= CHROMIUM_QUIET_MS;
}

/** A desktop asleep on an outdated image for longer than `days` is stopped so it moves on next use. */
export function shouldStopSleeper(outdatedReason: string | null, asleepSince: number, days: number, now: number): boolean {
  return days > 0 && !!outdatedReason && now - asleepSince > days * DAY;
}

/** Read the markers `PATCH_SCRIPT` prints. */
export function parsePatchOutput(output: string): { upgraded: number; chromiumChanged: boolean; chromiumStale: boolean } {
  const n = output.match(/^TANDESK-UPGRADED (\d+)/m);
  const c = output.match(/^TANDESK-CHROMIUM (\S*) (\S*)/m);
  return { upgraded: n ? Number(n[1]) : 0, chromiumChanged: !!c && c[1] !== "" && c[1] !== c[2], chromiumStale: /^TANDESK-STALE/m.test(output) };
}

/**
 * Runs as root inside a desktop: counts pending upgrades first and does nothing when there are none.
 * Niced, non-interactive, keeps existing config files, waits for a dpkg lock a tool call may hold,
 * and clears the apt caches so the writable layer stays small.
 * Chromium is stale when it started before its binary last changed on disk (ctime: dpkg keeps the
 * build's mtime). Not `readlink /proc/<pid>/exe`: that is empty under gVisor.
 */
export const PATCH_SCRIPT = `export DEBIAN_FRONTEND=noninteractive
V() { dpkg-query -W -f='\${Version}' chromium 2>/dev/null; }
apt-get update -qq -o DPkg::Lock::Timeout=120 || exit 10
n=$(apt-get -s upgrade | grep -c '^Inst')
echo "TANDESK-UPGRADED $n"
before=$(V)
if [ "$n" -gt 0 ]; then
  nice -n 19 apt-get -y -qq -o DPkg::Lock::Timeout=120 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade; rc=$?
else rc=0; fi
apt-get clean; rm -rf /var/lib/apt/lists/*
echo "TANDESK-CHROMIUM $before $(V)"
pid=$(pgrep -o -x chromium)
if [ -n "$pid" ]; then
  age=$(ps -o etimes= -p "$pid" | tr -d ' '); changed=$(stat -c %Z /usr/lib/chromium/chromium 2>/dev/null)
  [ -n "$age" ] && [ -n "$changed" ] && [ "$changed" -gt $(( $(date +%s) - age )) ] && echo TANDESK-STALE
fi
exit $rc`;
