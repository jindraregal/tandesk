import { createBrowser } from "./browser.ts";
import { loadConfig } from "./config.ts";
import { createCore } from "./core.ts";
import { openDb } from "./db.ts";
import { createDesktop } from "./desktop.ts";
import { createDocker } from "./docker.ts";
import { createHttp } from "./http.ts";
import { createPatching } from "./patching.ts";
import { createPush } from "./push.ts";
import { createSignIn } from "./signin.ts";
import { createTokens } from "./tokens.ts";
import { createVault } from "./vault.ts";

const config = loadConfig();
const db = openDb(config.dataDir);
const docker = createDocker(config);
const push = createPush(config, db);
const tokens = createTokens(config, db);
const core = createCore(config, db, docker, push);
const desktop = createDesktop(docker);
const browser = createBrowser(docker);
core.onBeforeStop((vm) => browser.shutdown(vm));
const patching = createPatching(config, db, docker, core, browser);
core.onWake((vm) => patching.onWake(vm));
const vault = createVault(db);
const signin = createSignIn(db, core, browser, vault);
const server = createHttp({ config, core, docker, desktop, browser, push, tokens, vault, signin });

server.listen(config.port, "0.0.0.0", () => {
  console.log(`[tandesk] listening on :${config.port} — ${config.publicUrl}`);
  console.log(`[tandesk] MCP endpoint: ${config.publicUrl}/mcp — create API keys in the app (Settings → API keys)`);
  if (config.generated.length) {
    console.log("[tandesk] Generated on first boot (shown once):");
    for (const line of config.generated) console.log(`           ${line}`);
  }
});

// Build (or pull) the desktop image in the background so the first vm_create is fast. The network
// is made up front so host services (an upstream proxy on its gateway) can bind to it.
docker.ensureImage().catch((err) => console.error("[tandesk] desktop image:", err.message));
docker.ensureNetwork().catch((err) => console.error("[tandesk] desktop network:", err.message));
patching.start();
core.recordHomes().catch((err) => console.error("[tandesk] recording homes:", err.message));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.close();
    db.raw.close();
    process.exit(0);
  });
}
