// Copies for the screen user (browser uploads) against a fake Docker API: who reads, who writes,
// and what a file Claude's user can't read does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { loadConfig } from "../src/config.ts";
import { createDocker } from "../src/docker.ts";

/** One frame of an exec's output, as the Docker API multiplexes stdout (1) and stderr (2). */
function frame(kind: 1 | 2, text: string) {
  const body = Buffer.from(text);
  const head = Buffer.alloc(8);
  head[0] = kind;
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

/** A desktop holding `files`, behind a fake Docker API that runs no container. */
function fakeDesktop(files: Record<string, string>) {
  const d = createDocker(loadConfig({ DATA_DIR: mkdtempSync(join(tmpdir(), "tandesk-docker-")), ADMIN_PASSWORD: "x", PUBLIC_URL: "https://tandesk.test" }));
  const disk = new Map<string, string>();
  const runs: { user: string; script: string }[] = [];
  d.docker.getContainer = (() => ({
    exec: async ({ Cmd, User }: { Cmd: string[]; User: string }) => {
      const script = Cmd.find((c) => c.includes("$1")) ?? Cmd.join(" ");
      const args = Cmd.slice(Cmd.indexOf(script) + 2);
      runs.push({ user: User, script });
      let exitCode = 0;
      let stream: Duplex;
      if (script.includes("exec cat")) {
        const content = files[args[0]];
        if (content === undefined) exitCode = 1;
        stream = new Duplex({
          read() {
            this.push(content === undefined ? frame(2, "not a file, or no access\n") : frame(1, content));
            this.push(null);
          },
          write: (_c, _e, cb) => cb(),
        });
      } else if (script.includes('cat > "$1"')) {
        // Slow to start, as over a real socket: a source that fails at once has failed by then.
        await new Promise((r) => setTimeout(r, 30));
        const chunks: Buffer[] = [];
        stream = new Duplex({
          read() {},
          write: (c, _e, cb) => (chunks.push(c), cb()),
          final(cb) {
            disk.set(args[0], Buffer.concat(chunks).toString());
            this.push(null);
            cb();
          },
        });
      } else {
        if (script.includes("mv -f")) disk.set(args[1], disk.get(args[0])!), disk.delete(args[0]);
        stream = new Duplex({ read() { this.push(null); }, write: (_c, _e, cb) => cb() });
      }
      return { start: async () => stream, inspect: async () => ({ ExitCode: exitCode }) };
    },
  })) as any;
  return { d, disk, runs };
}

test("an upload is read as Claude's user and copied where only the screen user can open it", async () => {
  const { d, disk, runs } = fakeDesktop({ "/home/tandesk/report.pdf": "%PDF-1.7" });
  const [copy] = await d.copyToScreen("pc", ["/home/tandesk/report.pdf"], "agent");
  assert.match(copy, /^\/home\/desk\/\.tandesk-uploads\/[a-z0-9]+-[0-9a-f]{8}\/1\/report\.pdf$/);
  assert.deepEqual([...disk], [[copy, "%PDF-1.7"]]);
  assert.deepEqual(runs.filter((r) => r.script.includes("exec cat")).map((r) => r.user), ["tandesk"]);
  assert.ok(runs.filter((r) => !r.script.includes("exec cat")).every((r) => r.user === "desk"));
});

test("a file Claude's user can't read fails the upload cleanly, with nothing written", async () => {
  const { d, disk } = fakeDesktop({});
  await assert.rejects(d.copyToScreen("pc", ["/home/desk/.config/chromium/Default/Cookies"], "agent"), /cannot read .*: not a file, or no access/);
  assert.equal(disk.size, 0);
});
