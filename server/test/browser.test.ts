// Which tab the owner looks at: the sign-in panel offers the sign-ins of that tab's site, so with
// several tabs open it must be the one activated last, not the first in the list. Against a real
// Chromium (skipped without one) reached the way the control plane reaches a desktop's.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createBrowser, pickTab } from "../src/browser.ts";

const tab = (shown: boolean, rank: number, focused = false) => ({ shown, focused, rank });

test("pickTab: the tab on screen activated last, not the first one listed", () => {
  // Instagram opened first, the Google sign-in in a second window activated after it: both on screen.
  assert.equal(pickTab([tab(true, 1), tab(true, 0)], -1), 1);
  assert.equal(pickTab([tab(false, 2), tab(true, 1), tab(true, 0), tab(false, 3)], 0), 2);
  // A focused window wins over one activated later but left in the background.
  assert.equal(pickTab([tab(true, 0), tab(true, 1, true)], -1), 1);
  // A hidden tab activated last is not the one on screen.
  assert.equal(pickTab([tab(false, 0), tab(true, 1)], -1), 1);
  // Order unknown (DevTools list unreadable): the one tools selected, else the newest.
  assert.equal(pickTab([tab(true, Infinity), tab(true, Infinity), tab(true, Infinity)], 1), 1);
  assert.equal(pickTab([tab(false, Infinity), tab(false, Infinity)], -1), 1);
  assert.equal(pickTab([], -1), -1);
});

function chromiumPath() {
  const found = [process.env.CHROMIUM_PATH, (() => { try { return chromium.executablePath(); } catch { return undefined; } })(), "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return found.find((p) => p && existsSync(p));
}
const executablePath = chromiumPath();

test("peekUrl and visiblePage follow the tab activated last when it is not the first", { skip: !executablePath && "no Chromium" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "tandesk-tabs-"));
  const proc = spawn(executablePath!, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", "--no-sandbox", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  after(() => {
    proc.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  const port = await new Promise<number>((resolve, reject) => {
    let err = "";
    proc.stderr!.on("data", (d) => {
      err += d;
      const m = err.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) resolve(Number(m[1]));
    });
    proc.on("exit", () => reject(new Error(`Chromium exited: ${err.slice(-500)}`)));
  });
  // The desktop as the control plane sees it: curl on DevTools' HTTP side, a stream to its port.
  const docker = {
    exec: async (_vm: string, cmd: string[]) => {
      const res = await fetch(cmd.at(-1)!.replace(":9222", `:${port}`)).catch(() => null);
      return res?.ok ? { exitCode: 0, stdout: Buffer.from(await res.text()) } : { exitCode: 7, stdout: Buffer.alloc(0) };
    },
    bridge: (_vm: string) =>
      new Promise((resolve, reject) => {
        const s = connect(port, "127.0.0.1", () => resolve(s));
        s.once("error", reject);
      }),
  } as any;
  const browser = createBrowser(docker);
  after(() => browser.disconnect("vm"));

  const page = (name: string) => `data:text/html,<title>${name}</title>${name}`;
  await browser.newTab("vm", page("instagram"));
  await browser.newTab("vm", page("google"));
  await browser.newTab("vm", page("mail")); // tools last selected this one
  // The owner clicks the second tab in the live view: nothing of Tandesk's selects it.
  const owner = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  after(() => owner.close());
  const theirs = owner.contexts().flatMap((c) => c.pages());
  await theirs.find((p) => p.url() === page("google"))!.bringToFront();
  assert.equal(await browser.peekUrl("vm"), page("google"));
  assert.equal((await browser.visiblePage("vm")).url(), page("google"));
  // Then the first one.
  await theirs.find((p) => p.url() === page("instagram"))!.bringToFront();
  assert.equal(await browser.peekUrl("vm"), page("instagram"));
});
