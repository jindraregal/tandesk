// The MCP surface: one McpServer per client session, every tool a thin call into core.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { setTimeout as sleep } from "node:timers/promises";
import { SIZES, type Config } from "./config.ts";
import { sign } from "./crypto.ts";
import { UserError, type Core, type Principal } from "./core.ts";
import { locate, type BrowserApi } from "./browser.ts";
import type { Desktop, DesktopAction } from "./desktop.ts";
import { afterClick, boxPoint, mouseOptions, scrollSteps, type Box, type MouseOptions } from "./cursor.ts";
import type { Locator, Page } from "playwright-core";
import { HOME, type DockerApi, type RunAs } from "./docker.ts";
import type { VmRow } from "./db.ts";
import { CHOOSER_HOST, type Accounts } from "./accounts.ts";
import type { SignIn } from "./signin.ts";

export const INSTRUCTIONS = `Tandesk gives you durable, named Linux desktops ("virtual PCs") that keep running between conversations: \
a full Xfce desktop with Chromium (persistent logins), a root-capable terminal, and files. Use them for anything you can't do \
natively: browsing sites that need a login, running long jobs, installing any Linux app, automating GUIs.

Access: vm_create gives you a key for a new desktop. Keep it (write it down in your notes/memory) — passing key= on later calls \
works across conversations. Someone else's desktop needs vm_request_access; the owner approves it on their phone.

Working style:
- Prefer browser_* tools (DOM-level, cheap) over desktop_* (pixels) for web pages. browser_snapshot returns an accessibility tree; \
target elements with Playwright selectors like role=button[name="Sign in"], text=Continue, label=Email, or CSS.
- Prefer exec for anything a shell can do. Your shell user has no sudo: install packages with install_apps (apt, runs as root), \
or call vm_request_root if a task truly needs root (the owner approves it; until then as_root is refused).
- Never type passwords, 2FA codes or payment details yourself, and never try to solve captchas. Call request_human with a short \
reason; it returns a link — show it to the user verbatim — and the user is also notified on their phone. Then call wait_for_human \
until they press Continue or Cancel; the request never expires.
- While a human has taken over, screen and browser tools are paused (you can't see what they type). Wait, then continue.
- Files: your home is /home/tandesk; tools return absolute paths, use them. Put files meant for the user or the browser in \
~/Shared (the user sees it in the app; browser downloads land in ~/Shared/Downloads). To upload a file to a website, use \
browser_upload with its absolute path — never the native file dialog. Large files: file_link gives a URL for curl.
- When you're done with a desktop, put it to sleep (vm_power sleep), or stop it if it won't be needed for days. Idle desktops \
also fall asleep on their own (vm_auto_sleep); any tool call wakes them.`;

type Ctx = { config: Config; core: Core; docker: DockerApi; desktop: Desktop; browser: BrowserApi; accounts?: Accounts; signin?: SignIn };

const text = (t: string): CallToolResult => ({ content: [{ type: "text", text: t }] });
const json = (v: unknown): CallToolResult => text(JSON.stringify(v, null, 2));
const image = (png: Buffer, caption?: string): CallToolResult => ({
  content: [...(caption ? [{ type: "text" as const, text: caption }] : []), { type: "image", data: png.toString("base64"), mimeType: "image/png" }],
});

/** Keep the tail of long output, where errors usually are. */
function cap(s: string, max = 30_000) {
  return s.length <= max ? s : `… [${s.length - max} earlier chars cut]\n${s.slice(-max)}`;
}

const vmArg = { vm: z.string().describe("Desktop name"), key: z.string().optional().describe("Access key, if this session hasn't used the desktop yet") };

export function createMcpServer(ctx: Ctx, principal: () => Principal) {
  const { config, core, docker, desktop, browser, accounts } = ctx;
  const server = new McpServer({ name: "tandesk", version: "0.1.0" }, { instructions: INSTRUCTIONS, capabilities: { logging: {} } });

  /** Register a tool with uniform error handling: UserError → readable isError result. */
  function tool<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    run: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>,
    annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } = {},
  ) {
    server.registerTool(name, { description, inputSchema: shape, annotations }, (async (args: z.infer<z.ZodObject<S>>) => {
      try {
        // Counts as activity on the desktop until it returns, so auto-sleep never freezes a call mid-way.
        return await core.track((args as any)?.vm, () => run(args));
      } catch (err: any) {
        const msg = err instanceof UserError ? err.message : `Error: ${err?.message ?? err}`;
        if (!(err instanceof UserError)) console.warn(`[mcp] ${name}:`, err);
        return { isError: true, content: [{ type: "text", text: msg }] };
      }
    }) as any);
  }

  /**
   * Authorize + log in one step. `screen` tools (anything that sees or drives the screen or
   * browser) are refused while a human has taken over, so Claude never sees what they type.
   */
  async function use(args: { vm: string; key?: string }, action: string, detail = "", screen = false) {
    const p = principal();
    const vm = await core.authorize(p, args.vm, args.key);
    args.vm = vm.name; // a renamed desktop answers to its new name; tools below use the id
    if (screen) core.assertAgentControl(vm);
    core.log(vm.name, p.label, action, detail);
    return vm;
  }

  /** File and shell access runs as Claude's user unless the owner turned root on. */
  const fileUser = (vm: VmRow): RunAs => (vm.root ? "root" : "agent");
  function shellUser(vm: VmRow, asRoot?: boolean): RunAs {
    if (!asRoot) return "agent";
    if (!vm.root) throw new UserError(`Root is off for "${vm.name}". Use install_apps for packages, or call vm_request_root and wait for the owner to approve.`);
    return "root";
  }

  const uiUrl = (vm: string) => `${config.publicUrl}/#/vm/${vm}`;

  // ---- desktops -----------------------------------------------------------

  tool(
    "vm_create",
    "Create a new durable desktop (Linux + Xfce + Chromium). Returns an access key — keep it; it works in later conversations too. Takes ~10s (minutes on the very first boot while the image builds).",
    {
      name: z.string().describe("Short slug, e.g. 'research' or 'invoices' (a-z, 0-9, '-')"),
      size: z.enum(Object.keys(SIZES) as [string, ...string[]]).optional().describe(`${Object.entries(SIZES).map(([k, s]) => `${k}=${s.memoryMb / 1024}GB/${s.cpus}CPU`).join(", ")}; default ${config.defaultSize}`),
      proxy: z.string().optional().describe("Name of a configured egress proxy (see vm_list)"),
      strict: z.boolean().optional().describe("With a proxy: true (default) keeps the desktop offline while the proxy is down; false lets a route with falls_back_to_direct go direct"),
    },
    async ({ name, size, proxy, strict }) => {
      const { vm, key } = await core.createVm(principal(), name, size, proxy, strict ?? true);
      const egress = vm.proxy ? await core.checkEgress(vm.name) : null;
      return json({ created: vm.name, key, size: vm.size, proxy: vm.proxy, strict: !!vm.proxy_strict, egress, watch: uiUrl(vm.name), note: "Save the key; pass key= when you come back to this desktop from another conversation." });
    },
    { openWorldHint: true },
  );

  tool(
    "vm_list",
    "List all desktops (name, state, who created it, who is driving) and which ones this session can use. Also lists available proxy names.",
    {},
    async () => {
      const vms = await core.listVms();
      const p = principal();
      return json({
        desktops: vms.map((v) => ({
          name: v.title ?? v.name,
          state: v.state === "paused" ? "asleep" : v.state,
          size: v.size,
          proxy: v.proxy,
          ...(v.proxy ? { strict: !!v.proxy_strict, egress: v.egress } : {}),
          driving: v.controller === "human" ? "human" : "agent",
          root: !!v.root,
          created_by: v.created_by,
          last_active: new Date(v.last_active_at).toISOString(),
          auto_sleep_minutes: core.autoSleepOf(v),
          you_have_access: core.hasSessionAccess(p, v.name),
        })),
        proxies: core.listEgress().map((e) => ({ name: e.name, falls_back_to_direct: e.fallback })),
        resources: await core.budget(),
        image: docker.image.state === "ready" ? undefined : docker.image,
      });
    },
    { readOnlyHint: true },
  );

  tool(
    "vm_request_access",
    "Ask the owner for access to an existing desktop (e.g. another conversation's). They approve on their phone. Waits up to wait_seconds; if still pending, call again with approval_id to keep waiting. On approval you get a key.",
    {
      vm: z.string().optional().describe("Desktop to request (omit when polling with approval_id)"),
      reason: z.string().optional().describe("What you'll do there — shown to the owner"),
      approval_id: z.string().optional().describe("Poll an earlier request"),
      wait_seconds: z.number().min(0).max(50).optional().describe("How long to wait for a decision (default 45)"),
    },
    async ({ vm, reason, approval_id, wait_seconds }) => {
      const p = principal();
      let id = approval_id;
      if (!id) {
        if (!vm || !reason) throw new UserError("Pass vm and reason (or approval_id to poll).");
        const r = await core.requestAccess(p, vm, reason);
        if (r.status === "approved") return json({ status: "approved", note: "This session already has access." });
        id = r.approvalId!;
      }
      const r = await core.waitApproval(p, id, wait_seconds ?? 45);
      if (r.status === "pending") return json({ status: "pending", approval_id: id, note: "Not decided yet. Call again with approval_id to keep waiting." });
      return json({ status: r.status, vm: r.vm, ...(r.key ? { key: r.key, note: "Save this key." } : {}) });
    },
  );

  tool(
    "vm_power",
    "Start, stop, restart, sleep or wake a desktop. sleep freezes it instantly with everything open (memory stays reserved); stop frees memory. Both keep files and logins, and any tool use wakes or starts it again.",
    { ...vmArg, action: z.enum(["start", "stop", "restart", "sleep", "wake"]) },
    async (args) => {
      const p = principal();
      args.vm = (await core.authorizeNoStart(p, args.vm, args.key)).name;
      await core.power(args.vm, args.action, p.label);
      return json({ vm: args.vm, done: args.action });
    },
  );

  tool(
    "vm_resize",
    `Change a desktop's size (${Object.entries(SIZES).map(([k, s]) => `${k}=${s.memoryMb / 1024}GB/${s.cpus}CPU`).join(", ")}). Files, logins and open tabs stay; growing must fit the resource budget. If restart_needed comes back true, the desktop gets the new memory on its next restart.`,
    { ...vmArg, size: z.enum(Object.keys(SIZES) as [string, ...string[]]) },
    async (args) => {
      const p = principal();
      args.vm = (await core.authorizeNoStart(p, args.vm, args.key)).name;
      return json({ vm: args.vm, ...(await core.resizeVm(args.vm, args.size, p.label)) });
    },
  );

  tool(
    "vm_look",
    "Screen size, time zone and browser language of a desktop, e.g. so the browser matches where its proxy's IP is (Europe/Prague, cs-CZ). Leave a field out to keep it, \"\" for the default (1280x800, UTC, en-US). A change restarts the desktop: files and saved logins stay, open tabs reopen only if the browser restores them.",
    { ...vmArg, screen: z.string().optional(), timezone: z.string().optional(), language: z.string().optional() },
    async (args) => {
      const p = principal();
      args.vm = (await core.authorizeNoStart(p, args.vm, args.key)).name;
      return json({ vm: args.vm, ...(await core.setLook(args.vm, { screen: args.screen, timezone: args.timezone, language: args.language }, p.label)) });
    },
  );

  tool(
    "vm_mouse",
    "How the pointer moves on a desktop before desktop_action and browser_act clicks (ghost-cursor). smooth: glide there instead of jumping (default on). The rest are ghost-cursor's options with its defaults: moveSpeed (null = random), overshootThreshold 500 px, paddingPercentage 0 (0 = anywhere in the target, 100 = center), hesitate 0, waitForClick 0, moveDelay 2000 ms after a click (randomizeMoveDelay: 0..moveDelay), scrollSpeed 100 (instant), scrollDelay 200, maxTries 10. Leave fields out to keep them; reset=true for all defaults. Returns the options in force.",
    {
      ...vmArg,
      smooth: z.boolean().optional(),
      moveSpeed: z.number().min(0.1).max(100).nullable().optional(),
      overshootThreshold: z.number().min(0).max(10000).optional(),
      paddingPercentage: z.number().min(0).max(100).optional(),
      hesitate: z.number().min(0).max(10000).optional(),
      waitForClick: z.number().min(0).max(10000).optional(),
      moveDelay: z.number().min(0).max(10000).optional(),
      randomizeMoveDelay: z.boolean().optional(),
      scrollSpeed: z.number().min(1).max(100).optional(),
      scrollDelay: z.number().min(0).max(10000).optional(),
      maxTries: z.number().int().min(1).max(50).optional(),
      reset: z.boolean().optional(),
    },
    async ({ vm: name, key, reset, ...change }) => {
      const p = principal();
      const vm = await core.authorizeNoStart(p, name, key);
      return json({ vm: core.displayName(vm), mouse: core.setMouse(vm.name, reset ? null : change, p.label) });
    },
  );

  tool(
    "vm_auto_sleep",
    "Set how many idle minutes before a desktop falls asleep on its own (0 = never, and never idle-stopped; omit minutes for the server default). Running tool calls, file transfers, network traffic or CPU work keep it awake.",
    { ...vmArg, minutes: z.number().int().min(0).max(10080).optional() },
    async (args) => {
      const p = principal();
      const vm = await core.authorizeNoStart(p, args.vm, args.key);
      core.setAutoSleep(vm.name, args.minutes ?? null, p.label);
      return json({ vm: core.displayName(vm), auto_sleep_minutes: core.autoSleepOf(core.getVm(vm.name)!) });
    },
  );

  tool(
    "vm_delete",
    "Delete a desktop and its home volume. Always needs the owner's approval on their phone; returns an approval_id you can poll with vm_request_access.",
    vmArg,
    async (args) => {
      const p = principal();
      args.vm = (await core.authorizeNoStart(p, args.vm, args.key)).name;
      const id = await core.requestDelete(p, args.vm);
      return json({ status: "pending", approval_id: id, note: "The owner was asked to confirm the deletion." });
    },
    { destructiveHint: true },
  );

  tool(
    "vm_rename",
    "Rename a desktop. Keys, files and logins stay; its original name keeps working as an id.",
    { ...vmArg, new_name: z.string().describe("a-z, 0-9 and '-', 3-32 chars") },
    async (args) => {
      const p = principal();
      const vm = await core.authorizeNoStart(p, args.vm, args.key);
      core.renameVm(vm.name, args.new_name, p.label);
      return json({ renamed: args.new_name, was: core.displayName(vm) });
    },
  );

  tool(
    "vm_request_root",
    "Ask the owner to allow root for your commands on this desktop (exec as_root, files anywhere). Only when install_apps and your own user can't do the job: with root, you could read the logins the human made. Returns an approval_id to poll with vm_request_access.",
    { ...vmArg, reason: z.string().describe("Why root is needed — shown to the owner") },
    async (args) => {
      const vm = await use(args, "root requested", args.reason);
      if (vm.root) return json({ status: "approved", note: "Root is already on for this desktop." });
      const id = await core.requestRoot(principal(), args.vm, args.reason);
      return json({ status: "pending", approval_id: id, note: "Poll with vm_request_access approval_id." });
    },
  );

  tool(
    "vm_set_proxy",
    "Route the desktop's browser and terminal traffic through a configured egress proxy (e.g. a residential proxy), or 'none' for direct. A strict desktop goes offline while its proxy is down and is blocked if its public IP turns out to be the server's own; otherwise routes with falls_back_to_direct go direct meanwhile. Takes effect immediately; open tabs keep working. Returns the public IP the desktop now uses.",
    { ...vmArg, proxy: z.string().describe("Proxy name from vm_list, or 'none'"), strict: z.boolean().optional().describe("Fail closed (see above); omit to keep the current setting") },
    async (args) => {
      await use(args, "proxy", args.proxy);
      await core.applyProxy(args.vm, args.proxy === "none" ? null : args.proxy, args.strict);
      const vm = core.getVm(args.vm)!;
      const egress = vm.proxy ? await core.checkEgress(vm.name) : null;
      const ip = egress ? null : await docker.exec(args.vm, ["bash", "-lc", "curl -s -m 15 https://api.ipify.org || true"]);
      return json({ vm: args.vm, proxy: args.proxy, strict: !!vm.proxy_strict, ...(egress ?? { public_ip: ip!.stdout.toString().trim() || "unknown (check failed)" }) });
    },
  );

  // ---- terminal -----------------------------------------------------------

  tool(
    "exec",
    "Run a shell command (bash -lc) on the desktop as user 'tandesk' (no sudo; as_root needs the owner to have granted root, see vm_request_root). Returns stdout, stderr, exit code. Use background=true for long jobs: you get a log path to tail later.",
    {
      ...vmArg,
      command: z.string(),
      cwd: z.string().optional().describe(`Working directory (default ${HOME})`),
      timeout_seconds: z.number().min(1).max(1800).optional().describe("Default 120"),
      background: z.boolean().optional(),
      as_root: z.boolean().optional(),
    },
    async (args) => {
      const vm = await use(args, "exec", args.command);
      const as = shellUser(vm, args.as_root);
      if (args.background) {
        const id = `job-${Date.now().toString(36)}`;
        const log = `${HOME}/.tandesk/jobs/${id}.log`;
        const r = await docker.exec(
          args.vm,
          ["bash", "-lc", `mkdir -p ~/.tandesk/jobs && cd ${shellQuote(args.cwd ?? HOME)} && (setsid nohup bash -lc ${shellQuote(args.command)} > ${log} 2>&1 & echo $!)`],
          { as },
        );
        return json({ background: true, pid: r.stdout.toString().trim(), log, hint: `tail -n 50 ${log}` });
      }
      const r = await docker.exec(args.vm, ["bash", "-lc", args.command], { cwd: args.cwd, as, timeoutSeconds: args.timeout_seconds ?? 120 });
      return json({
        exit_code: r.exitCode,
        ...(r.exitCode === 124 ? { timed_out: true } : {}),
        ...(r.truncated ? { output_cut: "The command printed more than the server keeps; only the end is here. Redirect long output to a file." } : {}),
        stdout: cap(r.stdout.toString("utf8")),
        stderr: cap(r.stderr.toString("utf8"), 10_000),
      });
    },
    { openWorldHint: true },
  );

  tool(
    "install_apps",
    "Install Linux packages with apt (e.g. ['gimp', 'libreoffice-calc', 'ffmpeg']). For other sources (pip, npm, .deb from a URL, AppImage) use exec.",
    { ...vmArg, packages: z.array(z.string().regex(/^[a-z0-9][a-z0-9+.:=~-]*$/)).min(1) },
    async (args) => {
      await use(args, "install", args.packages.join(" "));
      const used = await docker.systemDiskBytes(args.vm);
      if (config.systemDiskGb && used > config.systemDiskGb * 1024 ** 3) {
        throw new UserError(`This desktop's system already holds ${(used / 1024 ** 3).toFixed(1)} GB of installed software (limit ${config.systemDiskGb} GB). Remove packages (apt-get purge via vm_request_root) or use another desktop.`);
      }
      const r = await docker.exec(
        args.vm,
        ["bash", "-lc", `apt-get update -qq -o DPkg::Lock::Timeout=300 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq -o DPkg::Lock::Timeout=300 --no-install-recommends ${args.packages.join(" ")}`],
        { as: "root", timeoutSeconds: 1200 },
      );
      if (r.exitCode === 0) core.recordPackages(args.vm, args.packages);
      return json({ exit_code: r.exitCode, output: cap(r.stdout.toString() + r.stderr.toString(), 8000) });
    },
    { openWorldHint: true },
  );

  // ---- files --------------------------------------------------------------

  tool(
    "file_read",
    "Read a file from the desktop (≤ 8 MB; use file_link for bigger). Text comes back as text, images as images, other binaries as base64 (≤ 2 MB).",
    { ...vmArg, path: z.string() },
    async (args) => {
      const vm = await use(args, "read", args.path);
      const data = await docker.getFile(args.vm, absolute(args.path), fileUser(vm)).catch((e) => Promise.reject(new UserError(e.message)));
      if (/\.(png|jpe?g|gif|webp)$/i.test(args.path) && data.length < 5_000_000) {
        const ext = args.path.split(".").pop()!.toLowerCase().replace("jpg", "jpeg");
        return { content: [{ type: "image", data: data.toString("base64"), mimeType: `image/${ext}` }] };
      }
      const utf8 = data.toString("utf8");
      if (!utf8.includes("�")) return text(cap(utf8, 200_000));
      if (data.length > 2_000_000) throw new UserError(`Binary file is ${data.length} bytes; use file_link to download it.`);
      return json({ path: args.path, bytes: data.length, base64: data.toString("base64") });
    },
    { readOnlyHint: true },
  );

  tool(
    "file_write",
    "Write a file on the desktop (parent folders are created). content is text unless encoding='base64'. Returns the absolute path. ~/Shared is visible to the user in the Tandesk app; to upload the file to a website use browser_upload.",
    { ...vmArg, path: z.string(), content: z.string(), encoding: z.enum(["utf8", "base64"]).optional(), executable: z.boolean().optional() },
    async (args) => {
      const vm = await use(args, "write", args.path);
      const data = Buffer.from(args.content, args.encoding === "base64" ? "base64" : "utf8");
      await docker.putFile(args.vm, absolute(args.path), data, args.executable ? 0o775 : 0o664, fileUser(vm));
      const path = absolute(args.path);
      return json({ path, bytes: data.length, use_in_browser: `browser_upload with paths ["${path}"]` });
    },
  );

  tool(
    "file_list",
    "List a directory on the desktop (default ~/Shared).",
    { ...vmArg, path: z.string().optional() },
    async (args) => {
      const path = absolute(args.path ?? `${HOME}/Shared`);
      const vm = await use(args, "list", path);
      const r = await docker.exec(args.vm, ["find", path, "-maxdepth", "1", "-mindepth", "1", "-printf", "%y\t%s\t%TY-%Tm-%Td %TH:%TM\t%f\n"], { as: fileUser(vm) });
      if (r.exitCode !== 0) throw new UserError(r.stderr.toString().trim());
      const entries = r.stdout.toString().trim().split("\n").filter(Boolean).map((l) => {
        const [type, size, modified, name] = l.split("\t");
        return { name, path: `${path.replace(/\/$/, "")}/${name}`, type: type === "d" ? "dir" : type === "l" ? "link" : "file", size: Number(size), modified };
      });
      return json({ path, entries });
    },
    { readOnlyHint: true },
  );

  tool(
    "file_link",
    "Get a short-lived URL to move a big file. mode=download: GET the URL to fetch a file from the desktop. mode=upload: PUT the file body to the URL to put it on the desktop (curl -T file URL). Links expire after 15 minutes.",
    { ...vmArg, path: z.string(), mode: z.enum(["download", "upload"]) },
    async (args) => {
      const vm = await use(args, `link ${args.mode}`, args.path);
      // c: the link dies with this desktop, also if a new one of the same name replaces it.
      const token = sign(config.secrets.signingKey, "file", { vm: args.vm, c: vm.created_at, path: absolute(args.path), mode: args.mode, as: fileUser(vm) }, 15 * 60);
      const url = `${config.publicUrl}/files/${token}`;
      return json({
        url,
        path: absolute(args.path),
        curl: args.mode === "download" ? `curl -fL -o ${JSON.stringify(args.path.split("/").pop())} '${url}'` : `curl -fT ./local-file '${url}'`,
      });
    },
  );

  // ---- desktop (pixels) ---------------------------------------------------

  tool(
    "desktop_screenshot",
    "Screenshot of the whole desktop (1280×800). Use for native apps; for web pages prefer browser_snapshot.",
    vmArg,
    async (args) => {
      await use(args, "screenshot", "", true);
      return image(await desktop.screenshot(args.vm));
    },
    { readOnlyHint: true },
  );

  tool(
    "desktop_action",
    "Mouse/keyboard on the desktop via xdotool. Actions: click, double_click, right_click, middle_click, move (x,y); drag (x,y → to_x,to_y); scroll (x,y,direction,amount); type (text); key (keys, xdotool syntax: 'ctrl+l', 'Return', 'ctrl+a BackSpace'); clipboard_set (text); clipboard_get; launch (command, a GUI app). Set screenshot=true to get the screen back afterwards.",
    {
      ...vmArg,
      action: z.enum(["click", "double_click", "right_click", "middle_click", "move", "drag", "scroll", "type", "key", "clipboard_set", "clipboard_get", "launch"]),
      x: z.number().optional(),
      y: z.number().optional(),
      to_x: z.number().optional(),
      to_y: z.number().optional(),
      direction: z.enum(["up", "down", "left", "right"]).optional(),
      amount: z.number().int().min(1).max(30).optional(),
      text: z.string().optional(),
      keys: z.string().optional(),
      command: z.string().optional(),
      screenshot: z.boolean().optional(),
    },
    async (args) => {
      const vm = await use(args, args.action, args.action === "type" ? `${args.text?.length ?? 0} chars` : (args.keys ?? args.command ?? ""), true);
      const need = (k: keyof typeof args) => {
        if (args[k] === undefined) throw new UserError(`${args.action} needs ${String(k)}`);
      };
      if (["click", "double_click", "right_click", "middle_click", "move", "drag", "scroll"].includes(args.action)) (need("x"), need("y"));
      if (args.action === "drag") (need("to_x"), need("to_y"));
      if (args.action === "scroll") need("direction");
      if (["type", "clipboard_set"].includes(args.action)) need("text");
      if (args.action === "key") need("keys");
      if (args.action === "launch") need("command");
      const result = await desktop.act(args.vm, args as unknown as DesktopAction, mouseOptions(vm.mouse));
      if (args.screenshot) {
        await new Promise((r) => setTimeout(r, 400));
        return image(await desktop.screenshot(args.vm), result);
      }
      return text(result);
    },
  );

  // ---- browser (DOM) ------------------------------------------------------

  tool(
    "browser_navigate",
    "Open a URL in the desktop's Chromium (current tab) and return the page's accessibility snapshot. Logins persist between sessions.",
    { ...vmArg, url: z.string(), snapshot: z.boolean().optional().describe("Include the snapshot (default true)") },
    async (args) => {
      await use(args, "navigate", args.url, true);
      const page = await browser.page(args.vm);
      await page.goto(args.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForLoadState("load", { timeout: 5_000 }).catch(() => {});
      const info = await browser.pageInfo(page);
      if (args.snapshot === false) return json(info);
      return text(`${JSON.stringify(info)}\n\n${await browser.snapshot(page)}`);
    },
    { openWorldHint: true },
  );

  tool(
    "browser_snapshot",
    "Accessibility snapshot (mode=aria, default) or visible text (mode=text) of the current tab, optionally scoped to a selector.",
    { ...vmArg, selector: z.string().optional(), mode: z.enum(["aria", "text"]).optional() },
    async (args) => {
      await use(args, "snapshot", "", true);
      const page = await browser.page(args.vm);
      return text(`${JSON.stringify(await browser.pageInfo(page))}\n\n${await browser.snapshot(page, args.selector, args.mode)}`);
    },
    { readOnlyHint: true },
  );

  /**
   * GhostCursor.move for a browser target, with the desktop's real pointer: scroll it into view,
   * pick ghost-cursor's random point in it, walk there on screen, and try again (up to maxTries) if
   * the target moved meanwhile. Returns the point relative to the element, where Playwright then
   * clicks; undefined when the mouse options say jump (Playwright's own center click).
   */
  async function aim(vm: string, page: Page, l: Locator, o: MouseOptions): Promise<{ x: number; y: number } | undefined> {
    if (!o.smooth) return;
    await l.waitFor({ state: "visible", timeout: 15_000 });
    const before = await l.boundingBox();
    const view = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    if (before && o.scrollSpeed < 100) {
      const dy = before.y < 0 ? before.y : before.y + before.height > view.h ? before.y + before.height - view.h : 0;
      const dx = before.x < 0 ? before.x : before.x + before.width > view.w ? before.x + before.width - view.w : 0;
      for (const s of scrollSteps({ x: dx, y: dy }, o.scrollSpeed)) await page.mouse.wheel(s.x, s.y);
    }
    await l.scrollIntoViewIfNeeded({ timeout: 15_000 });
    let box = await l.boundingBox();
    if (!box) return;
    if (before && (before.x !== box.x || before.y !== box.y)) await sleep(o.scrollDelay);
    // Viewport to screen: the browser window's position plus its toolbar height (window chrome above the page).
    const at = await page.evaluate(() => ({ x: screenX + (outerWidth - innerWidth) / 2, y: screenY + outerHeight - innerHeight })).catch(() => null);
    for (let tries = 0; ; tries++) {
      const to = boxPoint(box, o.paddingPercentage);
      if (at) {
        const shift = (b: Box): Box => ({ ...b, x: b.x + at.x, y: b.y + at.y });
        await desktop.glide(vm, { x: to.x + at.x, y: to.y + at.y }, o, shift(box)).catch(() => {});
      }
      const now = await l.boundingBox();
      if (!now) return;
      const inside = to.x > now.x && to.x <= now.x + now.width && to.y > now.y && to.y <= now.y + now.height;
      if (inside || tries + 1 >= o.maxTries) {
        const p = inside ? to : boxPoint(now, 100);
        return { x: p.x - now.x, y: p.y - now.y };
      }
      box = now;
    }
  }

  tool(
    "browser_act",
    'Interact with the current tab. target is a Playwright selector: role=button[name="Sign in"], text=Continue, label=Email, placeholder=Search, css=.btn, or plain CSS. Actions: click, dblclick, fill (value), type (value, key by key), press (value e.g. "Enter"; target optional), select (value), check, uncheck, hover, wait_for (target appears), back, forward, reload.',
    {
      ...vmArg,
      action: z.enum(["click", "dblclick", "fill", "type", "press", "select", "check", "uncheck", "hover", "wait_for", "back", "forward", "reload"]),
      target: z.string().optional(),
      value: z.string().optional(),
      snapshot: z.boolean().optional().describe("Return a fresh snapshot afterwards"),
    },
    async (args) => {
      const vm = await use(args, `browser ${args.action}`, args.target ?? "", true);
      const page = await browser.page(args.vm);
      const o = mouseOptions(vm.mouse);
      const loc = () => {
        if (!args.target) throw new UserError(`${args.action} needs a target selector`);
        return locate(page, args.target).first();
      };
      const opts = { timeout: 15_000 };
      switch (args.action) {
        case "click":
        case "dblclick":
        case "check":
        case "uncheck": {
          const l = loc();
          const position = await aim(vm.name, page, l, o);
          if (position) await sleep(o.hesitate);
          const how = { ...opts, ...(position ? { position, delay: o.waitForClick } : {}) };
          if (args.action === "click") await l.click(how);
          else if (args.action === "dblclick") await l.dblclick(how);
          else if (args.action === "check") await l.check(position ? { ...opts, position } : opts);
          else await l.uncheck(position ? { ...opts, position } : opts);
          if (position) await sleep(afterClick(o));
          break;
        }
        case "fill": await loc().fill(args.value ?? "", opts); break;
        case "type": await loc().pressSequentially(args.value ?? "", { delay: 30, ...opts }); break;
        case "press": args.target ? await loc().press(args.value ?? "Enter", opts) : await page.keyboard.press(args.value ?? "Enter"); break;
        case "select": await loc().selectOption(args.value ?? "", opts); break;
        case "hover": {
          const l = loc();
          const position = await aim(vm.name, page, l, o);
          await l.hover(position ? { ...opts, position } : opts);
          break;
        }
        case "wait_for": await loc().waitFor({ timeout: 30_000 }); break;
        case "back": await page.goBack(opts); break;
        case "forward": await page.goForward(opts); break;
        case "reload": await page.reload(opts); break;
      }
      await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
      const info = await browser.pageInfo(page);
      if (!args.snapshot) return json({ ok: true, ...info });
      return text(`${JSON.stringify({ ok: true, ...info })}\n\n${await browser.snapshot(page)}`);
    },
  );

  tool(
    "browser_upload",
    "Attach file(s) from the desktop to an upload field on the current page — no file dialog involved. target: the <input type=file>, or the button/link that normally opens the file chooser. paths: absolute paths on the desktop (file_write/file_list return them). Never use the native file dialog with desktop tools.",
    { ...vmArg, target: z.string(), paths: z.array(z.string()).min(1).max(20) },
    async (args) => {
      const vm = await use(args, "browser upload", args.paths.join(", "), true);
      const paths = args.paths.map(absolute);
      // Chromium runs as the screen user and reads a file only when the page sends it, so it gets
      // copies read now with Claude's own permissions. A path can't be switched afterwards to the
      // screen user's private files, like Chromium's cookie database.
      const copies = await docker.copyToScreen(args.vm, paths, fileUser(vm)).catch((err) => {
        throw new UserError(`${err.message}. You can only upload files your own user can read, e.g. under /home/tandesk; check the path with file_list.`);
      });
      await browser.upload(vm.name, args.target, copies);
      const page = await browser.page(vm.name);
      return json({ ok: true, attached: paths, ...(await browser.pageInfo(page)), next: "Submit the form (browser_act click) if the site doesn't upload on its own." });
    },
  );

  tool(
    "browser_screenshot",
    "Screenshot of the current tab's viewport (or the full page).",
    { ...vmArg, full_page: z.boolean().optional() },
    async (args) => {
      await use(args, "browser screenshot", "", true);
      const page = await browser.page(args.vm);
      return image(await page.screenshot({ fullPage: !!args.full_page, timeout: 20_000 }), JSON.stringify(await browser.pageInfo(page)));
    },
    { readOnlyHint: true },
  );

  tool(
    "browser_eval",
    "Evaluate a JavaScript expression in the current tab and return the JSON-serializable result (e.g. extract a table).",
    { ...vmArg, expression: z.string() },
    async (args) => {
      await use(args, "browser eval", args.expression.slice(0, 120), true);
      const page = await browser.page(args.vm);
      const result = await page.evaluate(args.expression);
      return text(cap(JSON.stringify(result, null, 2) ?? "undefined", 50_000));
    },
  );

  tool(
    "browser_tabs",
    "List, open, select or close browser tabs. Tools act on the selected tab.",
    { ...vmArg, action: z.enum(["list", "new", "select", "close"]), index: z.number().int().optional(), url: z.string().optional() },
    async (args) => {
      await use(args, `tabs ${args.action}`, args.url ?? "", true);
      if (args.action === "new") await browser.newTab(args.vm, args.url);
      if (args.action === "select") await browser.selectTab(args.vm, args.index ?? 0);
      if (args.action === "close") await browser.closeTab(args.vm, args.index ?? 0);
      return json(await browser.tabs(args.vm));
    },
  );

  // ---- humans -------------------------------------------------------------

  tool(
    "request_human",
    "Ask the user to take over the desktop: captchas, logins, 2FA, payment, anything you must not or cannot do. Returns a one-time link to show the user verbatim (it opens the live desktop); they also get a push notification. Then call wait_for_human. A sign-in saved in the user's vault for the open site is one tap for them there (saved_signin). If the open tab is Google's account chooser (e.g. after 'Continue with Google') and one account is nearly always used for that service, Tandesk first picks it, and returns status signed_in without asking the user when that works.",
    {
      ...vmArg,
      reason: z.string().describe("What the user should do, e.g. 'Sign in to Google' (they may do it from their vault in one tap) or 'Solve the captcha on the LinkedIn login page'"),
      usual_account: z.boolean().optional().describe("false: don't pick the usually used account first (the task needs another one)"),
    },
    async (args) => {
      const vm = await use(args, "request human", args.reason);
      let note = "";
      if (accounts && args.usual_account !== false) {
        try {
          // Only Claude's own turn, on a chooser already open: never while the owner drives or a sign-in types.
          core.assertAgentControl(vm);
          if (new URL(await browser.peekUrl(args.vm)).hostname === CHOOSER_HOST) {
            const out = await accounts.tryUsual(await browser.visiblePage(args.vm));
            if (out.status === "signed_in") {
              core.log(args.vm, "tandesk", "signed in with the usual account", out.service);
              return json({ status: "signed_in", account: out.identity, service: out.service, note: out.step, next: "The user wasn't asked. Take a snapshot and continue." });
            }
            if (out.status === "failed") {
              core.log(args.vm, "tandesk", "usual account didn't sign in", out.service);
              note = out.step;
            } else if (out.status === "none" && out.hint) note = `Used most here: ${out.hint.identity}.`;
          }
        } catch {
          // Nothing to try: the user is asked as usual.
        }
      }
      // A saved sign-in for the open site: the link offers it, so the user restores the session in one
      // tap. Only its name is told; what it holds stays sealed for the user's devices.
      let saved = "";
      try {
        saved = (await ctx.signin?.suggest(args.vm))?.entries.find((e) => e.match)?.label ?? "";
      } catch {}
      if (saved) note = [note, `Saved sign-in: ${saved}, one tap.`].filter(Boolean).join(" ");
      const h = await core.requestHuman(principal(), args.vm, args.reason, note);
      return json({
        handoff_id: h.id,
        link: h.link,
        ...(note ? { note } : {}),
        ...(saved ? { saved_signin: saved } : {}),
        tell_the_user: `Please open ${h.link} to ${args.reason.replace(/\.$/, "")}${saved ? ` (your saved sign-in for ${saved} is one tap there)` : ""}, then press "Done" there.`,
        next: "Call wait_for_human with handoff_id.",
      });
    },
  );

  tool(
    "wait_for_human",
    "Wait (up to wait_seconds) for the user to finish a handoff. Returns status (pending/active/done/dismissed) and any note they left. A handoff never expires: your task is paused, not failed, until the user presses Continue or Cancel, so keep calling while it's pending or active, however long it takes.",
    { handoff_id: z.string(), wait_seconds: z.number().min(0).max(50).optional() },
    async ({ handoff_id, wait_seconds }) => {
      const h = await core.waitHandoff(handoff_id, wait_seconds ?? 45);
      return json({
        status: h.status,
        vm: h.vm,
        note: h.note,
        next:
          h.status === "done" ? "The desktop is yours again. Take a screenshot/snapshot to see what changed."
          : h.status === "active" ? "The user is on it. Call wait_for_human again."
          : h.status === "pending" ? "The user hasn't opened it yet. Call wait_for_human again; the request doesn't expire."
          : h.status === "dismissed" ? "The user dismissed this request without doing it. Don't wait for it; ask again with request_human only if it's still needed."
          : "This handoff is over. Ask again with request_human if still needed.",
      });
    },
    { readOnlyHint: true },
  );

  return server;
}

function absolute(path: string) {
  if (path.startsWith("~/")) return `${HOME}/${path.slice(2)}`;
  if (path === "~") return HOME;
  return path.startsWith("/") ? path : `${HOME}/${path}`;
}

function shellQuote(s: string) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
