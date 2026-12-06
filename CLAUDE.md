# Tandesk — notes for Claude

- Server: `server/src`, TypeScript executed directly by Node 24 (type stripping) — no build step.
  Only erasable syntax (no enums, namespaces, parameter properties); imports use `.ts` extensions.
- Check: `cd server && npm run typecheck && npm test`.
- End-to-end: run the server (`DOCKER_HOST=unix://$HOME/.docker/run/docker.sock DATA_DIR=./data PORT=8799 ADMIN_PASSWORD=dev MCP_TOKENS=dev:dev node src/main.ts`),
  then `node test/smoke.ts http://127.0.0.1:8799 dev`.
- Keep the footprint small: no frameworks in `ui/` (vanilla ES modules), new server deps only if
  they're proven and MIT/Apache/MPL licensed.
- Desktops are never on a network with the control plane — reach them via `docker.exec` / `docker.bridge`.
- Tool descriptions and `INSTRUCTIONS` in `mcp.ts` are product surface: keep them short and precise.
- Text Claude can influence (names, reasons, file names, client names) is untrusted in the owner's app:
  escape it in `ui/`, and add no inline scripts, the Content-Security-Policy in `http.ts` forbids them.
- Signed tokens (`crypto.ts`) carry a type; verify each as the one type it may be. The security model
  and its known limits are in `docs/ARCHITECTURE.md`; keep it true when access or isolation changes.
