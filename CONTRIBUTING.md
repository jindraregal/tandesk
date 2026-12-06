# Contributing

Thanks for looking. Tandesk is small on purpose, and changes that keep it small are the easiest to
merge.

## Layout

| Path | What |
| --- | --- |
| `server/src` | The control plane: MCP tools, the app's API, Docker orchestration. TypeScript run directly by Node 24, no build step |
| `ui/` | The phone app: vanilla ES modules, no framework, no build step |
| `desktop/` | The desktop image: Debian, Xvnc, Xfce, Chromium, gost, run by supervisord |
| `plugin/` | Claude Code plugin: MCP config and a skill |
| `docs/` | [ARCHITECTURE.md](docs/ARCHITECTURE.md) (how it works, and the security model) and [DEPLOY.md](docs/DEPLOY.md) |

## Develop

You need Node 24 and, to run desktops, Docker.

```bash
cd server
npm ci
npm run typecheck && npm test        # no Docker needed
```

Run the server against your local Docker and try it end to end:

```bash
DATA_DIR=./data PORT=8799 ADMIN_PASSWORD=dev MCP_TOKENS=dev:dev node src/main.ts
node test/smoke.ts http://127.0.0.1:8799 dev          # creates a desktop and uses most tools
node test/security.ts http://127.0.0.1:8799 dev dev   # the separation between Claude and the screen
```

The first run builds the desktop image (about five minutes). The app is at
`http://127.0.0.1:8799`, password `dev`.

## House rules

- **TypeScript that Node can run as is.** Only erasable syntax: no enums, namespaces or parameter
  properties. Imports carry the `.ts` extension.
- **No frameworks in `ui/`,** and no build step anywhere.
- **New server dependencies** only if they are proven and MIT, Apache-2.0 or MPL-2.0 licensed. Say
  why in the pull request.
- **Desktops are never on a network with the control plane.** Reach them through `docker.exec` and
  `docker.bridge`.
- **Text in `mcp.ts` is product surface.** Tool descriptions and `INSTRUCTIONS` are read by a model
  on every connection: keep them short and exact.
- **Anything Claude can influence is untrusted** when it reaches the owner's app: names, reasons,
  file names, client names. Escape it (`esc()` in `ui/app.js`), and don't add inline scripts: the
  Content-Security-Policy forbids them.
- **Tests.** Pure decisions get a unit test in `server/test/unit.test.ts`; who-may-do-what gets one
  in `server/test/http.test.ts`. Changes to `desktop/` or to how desktops are reached need a run of
  `smoke.ts` and `security.ts`; say in the pull request that you ran them, and on which runtime
  (runc or gVisor).

## Pull requests

One change per pull request, with the reason in the description. Update the docs in the same
change when behaviour or configuration changes: the configuration table in `README.md`, and
`docs/ARCHITECTURE.md` for anything about access or isolation.

Security problems go through [SECURITY.md](SECURITY.md), not a public issue.

By contributing you agree that your work is licensed under the [Apache License 2.0](LICENSE).
