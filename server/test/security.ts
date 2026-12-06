// Checks that the desktop keeps the human's secrets away from Claude's tools.
// node test/security.ts <url> <api-key> <admin-password>   (against a running server)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [url = "http://127.0.0.1:8080", token = "", password = ""] = process.argv.slice(2);
const vm = `sec-${Date.now().toString(36)}`;
const client = new Client({ name: "tandesk-security", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));

let failures = 0;
const text = (r: any) => r.content.map((c: any) => c.text ?? "").join(" ");
const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: { vm, ...args } })) as any;
const sh = async (command: string, extra: Record<string, unknown> = {}) => JSON.parse(text(await call("exec", { command, ...extra })));
function check(label: string, ok: boolean, detail = "") {
  console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

// Admin session for approvals and takeover.
const login = await fetch(`${url}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) });
const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
const admin = (path: string, body: unknown = {}) =>
  fetch(`${url}/api${path}`, { method: "POST", headers: { cookie, "x-tandesk": "1", "content-type": "application/json" }, body: JSON.stringify(body) });

await client.callTool({ name: "vm_create", arguments: { name: vm, size: "small" } });
await call("browser_navigate", { url: "https://example.com", snapshot: false });

const profile = await sh("ls /home/desk/.config 2>&1; cat /home/desk/.Xauthority 2>&1 | head -c 20");
check("shell can't read the desk user's home (Chromium profile)", /Permission denied/.test(profile.stdout), profile.stdout.trim().split("\n")[0]);
const sudo = await sh("sudo -n true 2>&1 || echo NO_SUDO");
check("shell has no sudo", /NO_SUDO|not found|command not found/.test(sudo.stdout));
const cdp = await sh("curl -s -m 3 --noproxy '*' http://127.0.0.1:9222/json/version && echo CDP_OPEN || echo CDP_BLOCKED");
check("shell is firewalled off Chromium DevTools", cdp.stdout.includes("CDP_BLOCKED"));
const vnc = await sh("timeout 3 bash -c '</dev/tcp/127.0.0.1/5900' && echo VNC_OPEN || echo VNC_BLOCKED");
check("shell is firewalled off the VNC screen", vnc.stdout.includes("VNC_BLOCKED"));
const snoop = await sh("xwd -root -silent >/dev/null 2>&1 && echo SCREEN_READ || echo SCREEN_DENIED; xinput list >/dev/null 2>&1 && echo INPUT_READ || echo INPUT_DENIED", {});
check("shell's X cookie can't capture the screen", snoop.stdout.includes("SCREEN_DENIED"), snoop.stdout.trim().replace(/\n/g, " "));
check("shell's X cookie can't read input devices", snoop.stdout.includes("INPUT_DENIED"));
const fr = await call("file_read", { path: "/home/desk/.Xauthority" });
check("file_read can't reach the desk user's files", !!fr.isError, text(fr).slice(0, 60));

const smuggle = await call("browser_upload", { target: "body", paths: ["/home/desk/.Xauthority"] });
check("browser_upload refuses the desk user's private files", !!smuggle.isError, text(smuggle).slice(0, 70));

const peek = await call("browser_navigate", { url: "file:///home/desk/.Xauthority" });
check("the browser won't open the desk user's files for Claude", !!peek.isError || !/MIT-MAGIC|\x00/.test(text(peek)) && /blocked|ERR_/i.test(text(peek)), text(peek).slice(0, 90));
await call("browser_navigate", { url: "https://example.com", snapshot: false });

const asRoot = await call("exec", { command: "id -u", as_root: true });
check("as_root is refused until the owner grants root", !!asRoot.isError);
const req = JSON.parse(text(await call("vm_request_root", { reason: "security test" })));
const approved = await admin(`/approvals/${req.approval_id}/approve`);
const rootNow = await sh("id -u", { as_root: true });
check("after approval, as_root works", approved.ok && rootNow.stdout.trim() === "0");
await admin(`/vms/${vm}/root`, { on: false });

const shared = await sh("touch ~/Shared/from-claude && ls -ld ~/Shared/Downloads");
check("Shared folder and browser downloads are reachable for Claude", shared.exit_code === 0, shared.stdout.trim());

await admin(`/vms/${vm}/takeover`);
const snap = await call("browser_snapshot", {});
const shot = await call("desktop_screenshot", {});
check("while a human drives, screen and browser tools are paused", !!snap.isError && !!shot.isError);
await admin(`/vms/${vm}/release`);
const after = await call("browser_snapshot", {});
check("after hand-back, browser tools work again", !after.isError);

const fw = await sh("cat /run/tandesk-firewall 2>/dev/null || echo unknown");
check("desktop firewall is active", fw.stdout.trim() === "ok", fw.stdout.trim());

if (process.env.PROXY_NAME) {
  await call("vm_set_proxy", { proxy: process.env.PROXY_NAME });
  const ps = await sh("ps -eo args | grep '[g]ost'; cat /etc/tandesk/gost.json 2>&1 | head -c 60");
  check("proxy credentials aren't visible in ps or readable", !ps.stdout.includes("secret") && /Permission denied/.test(ps.stdout), ps.stdout.trim().replace(/\n/g, " | "));
  const direct = await sh("curl -s -m 5 --noproxy '*' https://example.com >/dev/null && echo DIRECT_OK || echo DIRECT_BLOCKED");
  check("with a proxy on, direct (non-proxy) traffic is blocked", direct.stdout.includes("DIRECT_BLOCKED"));
  await call("vm_set_proxy", { proxy: "none" });
}

await admin(`/vms/${vm}/delete`);
await client.close();
console.log(failures ? `${failures} check(s) failed` : "all security checks passed");
process.exit(failures ? 1 : 0);
