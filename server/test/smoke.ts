// End-to-end smoke test against a running server: node test/smoke.ts <url> <token>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [url = "http://127.0.0.1:8080", token = ""] = process.argv.slice(2);
const vm = process.env.SMOKE_VM ?? `smoke-${Date.now().toString(36)}`;
const client = new Client({ name: "tandesk-smoke", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));

async function call(name: string, args: Record<string, unknown> = {}) {
  const t = Date.now();
  const r: any = await client.callTool({ name, arguments: args });
  const parts = r.content.map((c: any) => (c.type === "text" ? c.text.slice(0, 400) : `[${c.type} ${c.data?.length ?? 0}b64]`)).join(" | ");
  console.log(`${r.isError ? "✗" : "✓"} ${name} (${Date.now() - t} ms): ${parts.replace(/\s+/g, " ")}`);
  if (r.isError && !process.env.SMOKE_SOFT) throw new Error(`${name} failed`);
  return r;
}

const tools = await client.listTools();
console.log(`${tools.tools.length} tools: ${tools.tools.map((t) => t.name).join(", ")}`);
await call("vm_create", { name: vm, size: "small" });
await call("vm_list");
await call("exec", { vm, command: "uname -a && whoami && sudo -n true && echo sudo-ok" });
await call("file_write", { vm, path: "~/Shared/hello.txt", content: "hi from smoke" });
await call("file_read", { vm, path: "~/Shared/hello.txt" });
await call("file_list", { vm });
await call("browser_navigate", { vm, url: "https://example.com" });
await call("browser_act", { vm, action: "click", target: "role=link" });
await call("browser_navigate", { vm, url: "https://httpbin.org/forms/post", snapshot: false });
await call("browser_act", { vm, action: "fill", target: "label=Customer name:", value: "Tandesk" });
await call("browser_tabs", { vm, action: "list" });
await call("desktop_screenshot", { vm });
await call("desktop_action", { vm, action: "clipboard_set", text: "clip" });
await call("desktop_action", { vm, action: "clipboard_get" });
await call("file_link", { vm, path: "~/Shared/hello.txt", mode: "download" });
await call("request_human", { vm, reason: "smoke test handoff" });
if (!process.env.SMOKE_KEEP) await call("vm_power", { vm, action: "stop" });
await client.close();
console.log("smoke ok:", vm);
