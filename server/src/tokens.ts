// API keys for MCP clients: stored as sha256, created and revoked in the app,
// with every machine that used them recorded (IP, country, client, user agent).
import type { IncomingMessage } from "node:http";
import type { Config } from "./config.ts";
import { randomToken, sha256 } from "./crypto.ts";
import type { Db } from "./db.ts";
import { UserError } from "./core.ts";

export type TokenRow = {
  id: string;
  name: string;
  prefix: string;
  source: "app" | "env";
  created_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
  use_count: number;
};

export type SeenRow = { ip: string; country: string | null; client: string; user_agent: string; first_seen: number; last_seen: number; requests: number };

/** Where a request came from, as far as the proxies in front tell us. */
export function requestOrigin(req: IncomingMessage) {
  const h = req.headers;
  const ip =
    (h["cf-connecting-ip"] as string) ??
    (h["x-forwarded-for"] as string)?.split(",")[0]?.trim() ??
    (h["x-real-ip"] as string) ??
    req.socket.remoteAddress ??
    "unknown";
  return { ip, country: (h["cf-ipcountry"] as string) ?? null, userAgent: ((h["user-agent"] as string) ?? "").slice(0, 300) };
}

export function createTokens(config: Config, db: Db) {
  function insert(name: string, token: string, source: "app" | "env") {
    const id = `key_${randomToken(6)}`;
    db.run(
      "INSERT INTO api_tokens (id, name, token_hash, prefix, source, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      id, name.slice(0, 60), sha256(token), `${token.slice(0, 8)}…`, source, Date.now(),
    );
    return id;
  }

  // Env tokens (MCP_TOKENS) are imported once; revoking one in the app sticks across restarts.
  for (const [token, name] of config.envTokens) {
    if (!db.get("SELECT id FROM api_tokens WHERE token_hash = ?", sha256(token))) insert(name, token, "env");
  }
  // No key is generated on first boot: the owner makes them in the app, so none lands in the logs.

  const columns = "id, name, prefix, source, created_at, revoked_at, last_used_at, use_count";

  return {
    create(name: string): { token: string; row: TokenRow } {
      const clean = name.trim();
      if (!clean) throw new UserError("Give the key a name, e.g. the machine or app that will use it.");
      const token = `tdk_${randomToken(24)}`;
      const id = insert(clean, token, "app");
      return { token, row: db.get<TokenRow>(`SELECT ${columns} FROM api_tokens WHERE id = ?`, id)! };
    },

    list() {
      return db.all<TokenRow>(`SELECT ${columns} FROM api_tokens ORDER BY revoked_at IS NOT NULL, created_at DESC`).map((t) => ({
        ...t,
        seen: db.all<SeenRow>(
          "SELECT ip, country, client, user_agent, first_seen, last_seen, requests FROM token_seen WHERE token_id = ? ORDER BY last_seen DESC LIMIT 20",
          t.id,
        ),
      }));
    },

    revoke(id: string) {
      const r = db.run("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", Date.now(), id);
      if (Number(r.changes) !== 1) throw new UserError("Key not found or already revoked.");
    },

    rename(id: string, name: string) {
      if (!name.trim()) throw new UserError("Name can't be empty.");
      db.run("UPDATE api_tokens SET name = ? WHERE id = ?", name.trim().slice(0, 60), id);
    },

    /** Checked on every MCP request, so a revoke takes effect immediately. */
    verify(presented: string | undefined): TokenRow | null {
      if (!presented) return null;
      return db.get<TokenRow>(`SELECT ${columns} FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL`, sha256(presented)) ?? null;
    },

    /** Record a use: two small SQLite writes per MCP request. */
    touch(token: TokenRow, req: IncomingMessage, client: string) {
      const { ip, country, userAgent } = requestOrigin(req);
      const now = Date.now();
      db.run("UPDATE api_tokens SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?", now, token.id);
      db.run(
        `INSERT INTO token_seen (token_id, ip, country, client, user_agent, first_seen, last_seen, requests) VALUES (?, ?, ?, ?, ?, ?, ?, 1)
         ON CONFLICT (token_id, ip, client, user_agent) DO UPDATE SET last_seen = excluded.last_seen, country = excluded.country, requests = requests + 1`,
        token.id, ip, country, client, userAgent, now, now,
      );
    },

    activeCount: () => db.get<{ n: number }>("SELECT count(*) AS n FROM api_tokens WHERE revoked_at IS NULL")!.n,
    everUsed: () => !!db.get("SELECT id FROM api_tokens WHERE last_used_at IS NOT NULL LIMIT 1"),
  };
}

export type Tokens = ReturnType<typeof createTokens>;
