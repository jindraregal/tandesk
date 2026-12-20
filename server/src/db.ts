import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

export type Controller = "agent" | "human";

export type VmRow = {
  name: string;
  size: string;
  proxy: string | null;
  controller: Controller;
  /** Display name after a rename; `name` stays the internal id (container, disk, keys). */
  title: string | null;
  /** Root for Claude's commands, granted by the owner. Off by default. */
  root: number;
  /** Where /home lives (see HomeKind); null for desktops from before it was recorded. */
  home: "disk" | "dir" | "volume" | null;
  /** apt packages installed with install_apps (JSON array), reinstalled when the container is rebuilt. */
  packages: string | null;
  /** Minutes of idleness before the desktop falls asleep; null = server default (AUTO_SLEEP_MINUTES), 0 = never. */
  auto_sleep_minutes: number | null;
  /** Fail closed: never past the proxy, not even its fallback; blocked when the public IP is the server's own. */
  proxy_strict: number;
  screen: string | null;
  timezone: string | null;
  language: string | null;
  /** Mouse options that differ from cursor.ts MOUSE_DEFAULTS (JSON); null = all defaults. */
  mouse: string | null;
  created_by: string;
  created_at: number;
  last_active_at: number;
};

export type ApprovalRow = {
  id: string;
  kind: "access" | "delete" | "root";
  vm: string;
  requester: string;
  reason: string;
  status: "pending" | "approved" | "denied" | "expired";
  created_at: number;
  decided_at: number | null;
  /** Plaintext key for an approved access request, cleared once the requester collects it. */
  issued_key: string | null;
};

export type HandoffRow = {
  id: string;
  vm: string;
  reason: string;
  requester: string;
  token_hash: string;
  status: "pending" | "active" | "done" | "dismissed" | "cancelled" | "expired";
  note: string | null;
  created_at: number;
  expires_at: number;
  redeemed_at: number | null;
  done_at: number | null;
};

/** A way out to the internet a desktop can use: an upstream proxy, optionally falling back to direct. */
export type EgressRow = { name: string; url: string; fallback: number; source: "app" | "env"; created_at: number };

export type EventRow = { id: number; vm: string; actor: string; action: string; detail: string; at: number };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS vms (
  name TEXT PRIMARY KEY,
  size TEXT NOT NULL,
  proxy TEXT,
  controller TEXT NOT NULL DEFAULT 'agent',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS keys (
  id TEXT PRIMARY KEY,
  vm TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  holder TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  vm TEXT NOT NULL,
  requester TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  issued_key TEXT
);
CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  vm TEXT NOT NULL,
  reason TEXT NOT NULL,
  requester TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  note TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  done_at INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vm TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_vm ON events (vm, id);
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'app',
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  last_used_at INTEGER,
  use_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS token_seen (
  token_id TEXT NOT NULL,
  ip TEXT NOT NULL,
  country TEXT,
  client TEXT NOT NULL,
  user_agent TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (token_id, ip, client, user_agent)
);
CREATE TABLE IF NOT EXISTS egress (
  name TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  fallback INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'app',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vault_devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enc_key TEXT NOT NULL,
  sign_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  approved_at INTEGER,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS vault_entries (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  label TEXT NOT NULL,
  url TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vault_sealed (
  entry TEXT NOT NULL REFERENCES vault_entries (id) ON DELETE CASCADE,
  device TEXT NOT NULL REFERENCES vault_devices (id) ON DELETE CASCADE,
  box TEXT NOT NULL,
  PRIMARY KEY (entry, device)
);
CREATE TABLE IF NOT EXISTS signins (
  id TEXT PRIMARY KEY,
  vm TEXT NOT NULL,
  handoff TEXT NOT NULL,
  entry TEXT,
  label TEXT NOT NULL,
  status TEXT NOT NULL,
  step TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  sub TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS signin_recipes (
  domain TEXT PRIMARY KEY,
  steps TEXT NOT NULL,
  source TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  fails INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_ok_at INTEGER
);
`;

export type Db = ReturnType<typeof openDb>;

export function openDb(dataDir: string) {
  const db = new DatabaseSync(join(dataDir, "tandesk.db"));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  // Columns added after the first release.
  for (const ddl of ["ALTER TABLE keys ADD COLUMN last_used_at INTEGER", "ALTER TABLE vms ADD COLUMN root INTEGER NOT NULL DEFAULT 0", "ALTER TABLE vms ADD COLUMN title TEXT", "ALTER TABLE vms ADD COLUMN home TEXT", "ALTER TABLE vms ADD COLUMN packages TEXT", "ALTER TABLE vms ADD COLUMN auto_sleep_minutes INTEGER", "ALTER TABLE vms ADD COLUMN proxy_strict INTEGER NOT NULL DEFAULT 0", "ALTER TABLE vms ADD COLUMN screen TEXT", "ALTER TABLE vms ADD COLUMN timezone TEXT", "ALTER TABLE vms ADD COLUMN language TEXT", "ALTER TABLE vms ADD COLUMN mouse TEXT"]) {
    try {
      db.exec(ddl);
    } catch {
      // already there
    }
  }

  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];
  const get = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);

  return { raw: db, all, get, run };
}
