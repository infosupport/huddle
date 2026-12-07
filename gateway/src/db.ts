import Database from 'better-sqlite3';
import type { TrustedImage } from './custom-image';

const DB_PATH = process.env.DB_PATH || '/data/huddle.db';

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

export function initDb(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      domain TEXT NOT NULL,
      container_id TEXT,
      status TEXT NOT NULL CHECK(status IN ('requested','allow','deny')),
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      last_seen INTEGER NOT NULL DEFAULT (unixepoch()),
      request_count INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS docker_grants (
      container_id TEXT PRIMARY KEY,
      until INTEGER NOT NULL
    );
    -- Ephemeral sudo grants: per container we remember ONLY when the admin
    -- access to 'noot' expires (until, unix seconds). Deliberately NO password
    -- (not even a hash) — the fresh password is shown to the UI exactly once and
    -- then kept nowhere (finding #10). The sweeper uses this row to lock the
    -- account again on expiry.
    CREATE TABLE IF NOT EXISTS sudo_grants (
      container_id TEXT PRIMARY KEY,
      until INTEGER NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS docker_action_policies (
      container_id TEXT NOT NULL,
      action TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      PRIMARY KEY (container_id, action)
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL DEFAULT (unixepoch()),
      container_id TEXT,
      domain TEXT NOT NULL,
      port INTEGER,
      action TEXT NOT NULL,
      rule_id INTEGER,
      method TEXT,
      path TEXT,
      req_headers TEXT,
      req_body TEXT,
      res_status INTEGER,
      res_headers TEXT,
      res_body TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
    CREATE INDEX IF NOT EXISTS idx_audit_container ON audit_log(container_id);
    CREATE TABLE IF NOT EXISTS container_credentials (
      container_id TEXT PRIMARY KEY,
      password TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS containers (
      name TEXT PRIMARY KEY,
      airlocked INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS ext_kv (
      ext_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (ext_id, key)
    );
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version TEXT NOT NULL,
      image TEXT NOT NULL,
      port INTEGER NOT NULL,
      transport TEXT NOT NULL DEFAULT 'sse',
      manifest_json TEXT NOT NULL,
      container_id TEXT,
      status TEXT NOT NULL DEFAULT 'stopped',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    -- Sandboxes Huddle created through an environment provider (host pipe, see
    -- docs/host-pipe.md). Provider-agnostic: one row per (provider, name). Huddle
    -- only ever removes a sandbox that has a row here, so a box the user made by
    -- hand with the provider's own CLI is never touched from the portal.
    CREATE TABLE IF NOT EXISTS sandboxes (
      provider TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (provider, name)
    );
    -- Environment variable mappings (#108). The DEFINITIONS live in the CLI
    -- config (~/.huddle/config.json, see host-config.ts) so a team can review
    -- them in version control. What lives here is everything that must NOT be in
    -- a committed file, plus per-machine runtime state:
    --   env_secrets            the real secret value behind a secret mapping
    --   env_mapping_containers which mapping a container got, and the placeholder
    --                          it was handed instead of the secret
    --   env_mapping_workspaces the "remember for this workspace" pre-selection
    CREATE TABLE IF NOT EXISTS env_secrets (
      mapping_id INTEGER PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    -- Secrets keyed on the mapping's opaque uid rather than its numeric id.
    --
    -- The id is a small integer the operator can type: config.json is meant to be
    -- hand-edited, so an entry can be removed and another later written with the
    -- same id, and that entry would inherit this credential — redeemable towards
    -- ITS host allowlist, which the operator never granted. The uid is minted
    -- once, at creation, and stored next to the id in config.json; a hand-added
    -- entry carries no uid, so there is nothing for it to inherit, and a secret
    -- whose uid no longer appears in the config is simply unreachable. That makes
    -- cleaning orphans hygiene rather than a security control, so no unattended
    -- deletion has to be trusted with a credential.
    --
    -- env_secrets above is the legacy table; migrateEnvSecretsToUids() copies it
    -- across once uids exist and leaves it in place (same non-destructive
    -- approach as settings-migration.ts).
    CREATE TABLE IF NOT EXISTS env_mapping_secrets (
      uid TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    -- Persisted rather than in-memory (unlike token-exchange.ts): a container's
    -- Env survives a huddle restart, so the route from placeholder back to the
    -- real secret has to survive it too.
    CREATE TABLE IF NOT EXISTS env_mapping_containers (
      mapping_id INTEGER NOT NULL,
      container_id TEXT NOT NULL,
      placeholder TEXT,
      PRIMARY KEY (mapping_id, container_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_env_mapping_placeholder
      ON env_mapping_containers (placeholder) WHERE placeholder IS NOT NULL;
    -- Per-machine preference, not team configuration — hence the DB and not
    -- config.json (same reasoning as indexed_folders above).
    CREATE TABLE IF NOT EXISTS env_mapping_workspaces (
      workspace_dir TEXT NOT NULL COLLATE NOCASE,
      mapping_id INTEGER NOT NULL,
      PRIMARY KEY (workspace_dir, mapping_id)
    );
    -- What the user decided per rule of a project's huddle.json, per container
    -- (project-rules.ts). Kept like the container's rules: past a removal.
    CREATE TABLE IF NOT EXISTS project_rule_decisions (
      container_name TEXT NOT NULL,
      folder TEXT NOT NULL COLLATE NOCASE,
      item_key TEXT NOT NULL,      -- host (lowercase) + path, which keeps its case
      fingerprint TEXT NOT NULL,
      kind TEXT NOT NULL,          -- add | change | remove
      state TEXT NOT NULL,         -- applied | declined | later
      entry TEXT NOT NULL,         -- JSON: the file's rule item as decided on
      commit_info TEXT,            -- JSON: who last changed it in git, if known
      decided_at INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (container_name, folder, item_key)
    );
    CREATE TABLE IF NOT EXISTS approved_host_ports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      container_id TEXT NOT NULL,
      host_port INTEGER NOT NULL,
      container_port INTEGER NOT NULL DEFAULT 0,
      protocol TEXT NOT NULL DEFAULT 'tcp',
      description TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(container_id, host_port, protocol)
    );
    -- Inbound SSH (JetBrains Gateway): the host-loopback port of each
    -- devcontainer's SSH relay, kept stable across gateway restarts so a saved
    -- Gateway connection keeps working.
    CREATE TABLE IF NOT EXISTS ssh_relays (
      container_name TEXT PRIMARY KEY,
      port INTEGER NOT NULL UNIQUE
    );
    -- Image IDs Huddle produced itself (snapshots, images with the Huddle layer).
    -- Only these run without the layer; labels on an image can be forged.
    CREATE TABLE IF NOT EXISTS trusted_images (
      image_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('snapshot', 'derived')),
      layer_version TEXT
    );
    -- Firewall groups (#69): a named, reusable bundle of firewall rules for a
    -- product/service (OpenAI, GitHub, ...). Rules point at a group via
    -- rules.group_id. The shared flag marks a group meant to travel between
    -- installs; source records whether it was created in the UI (manual) or
    -- loaded from the team-managed rules folder (startup-folder).
    CREATE TABLE IF NOT EXISTS firewall_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      shared INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'manual',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_firewall_groups_name
      ON firewall_groups (name COLLATE NOCASE);
  `);

  // The folder index ('huddle indexfolder') is gone: the portal now browses the
  // host live through the host pipe (fs.list), so the stored snapshot is dead data.
  db.exec('DROP TABLE IF EXISTS indexed_folders');

  // Sandbox egress identity (docs/host-pipe.md): the SHA-256 of the proxy secret
  // a sandbox was created with, and the spec it was created from so it can be
  // recreated with a fresh secret.
  const sandboxCols = db.prepare('PRAGMA table_info(sandboxes)').all() as { name: string }[];
  if (!sandboxCols.some((c) => c.name === 'proxy_secret_hash')) {
    db.exec('ALTER TABLE sandboxes ADD COLUMN proxy_secret_hash TEXT');
  }
  if (!sandboxCols.some((c) => c.name === 'spec_json')) {
    db.exec('ALTER TABLE sandboxes ADD COLUMN spec_json TEXT');
  }

  const cols = db.prepare("PRAGMA table_info(rules)").all() as {name:string}[];
  if (!cols.some(c => c.name === 'expires_at')) {
    db.exec('ALTER TABLE rules ADD COLUMN expires_at INTEGER');
  }
  if (!cols.some(c => c.name === 'path_pattern')) {
    db.exec('ALTER TABLE rules ADD COLUMN path_pattern TEXT');
  }
  // path_mode marks a host-only rule as a "path allowlist": the bare domain is
  // then closed (status deny), but unknown subpaths are raised as 'requested' so
  // the operator can allow them one by one.
  if (!cols.some(c => c.name === 'path_mode')) {
    db.exec('ALTER TABLE rules ADD COLUMN path_mode INTEGER NOT NULL DEFAULT 0');
  }
  // no_intercept marks a host-only rule as "TLS inspection off": the proxy keeps
  // a raw tunnel for that domain (for clients that pin certificates or do not
  // trust the Huddle CA), for devcontainers and sandboxes alike.
  if (!cols.some(c => c.name === 'no_intercept')) {
    db.exec('ALTER TABLE rules ADD COLUMN no_intercept INTEGER NOT NULL DEFAULT 0');
  }
  // last_path stores the most recently seen full path that triggered a (grouped)
  // requested path rule, as a concrete example for the operator.
  if (!cols.some(c => c.name === 'last_path')) {
    db.exec('ALTER TABLE rules ADD COLUMN last_path TEXT');
  }
  // Firewall groups (#69): a rule may belong to one group (NULL = ungrouped).
  // added_by records the operator identity that created it (shown as "you" in
  // the UI); source is 'manual', 'startup-folder' (loaded from the team folder) or 'project-file' (a project's huddle.json, project-rules.ts).
  if (!cols.some(c => c.name === 'group_id')) {
    db.exec('ALTER TABLE rules ADD COLUMN group_id INTEGER');
  }
  if (!cols.some(c => c.name === 'added_by')) {
    db.exec('ALTER TABLE rules ADD COLUMN added_by TEXT');
  }
  if (!cols.some(c => c.name === 'source')) {
    db.exec("ALTER TABLE rules ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_rules_group ON rules(group_id)');

  // The placeholder a container holds is bound to the mapping's uid, not its
  // recyclable numeric id (#108) — see env_mapping_secrets. Backfilled from
  // mapping_id by migrateEnvSecretsToUids(); a row still NULL after that belongs
  // to a mapping the config no longer defines, and resolves to nothing.
  const envContainerCols = db.prepare("PRAGMA table_info(env_mapping_containers)").all() as { name: string }[];
  if (!envContainerCols.some(c => c.name === 'uid')) {
    db.exec('ALTER TABLE env_mapping_containers ADD COLUMN uid TEXT');
  }

  // Drop the legacy unique indexes FIRST. The lowercase migration below rewrites
  // `GIST.github.com` -> `gist.github.com`, which would collide with an existing
  // `gist.github.com` row while a stale (possibly case-sensitive) unique index is
  // still in place — aborting initDb() and preventing the upgraded gateway from
  // booting. Removing the constraints up front lets the UPDATE and the dedup run
  // freely; the case-insensitive index is (re)created afterwards.
  db.exec('DROP INDEX IF EXISTS idx_rules_domain_container');
  db.exec('DROP INDEX IF EXISTS idx_rules_domain_container_path');

  // Collapse case variants BEFORE lowercasing so the survivors are unique per
  // (domain, container, path) even case-insensitively. NOCASE in the GROUP BY so
  // `GIST.github.com` and `gist.github.com` coincide and only MAX(id) is kept;
  // this also prevents the lowercase UPDATE below from creating duplicates.
  db.exec(`
    DELETE FROM rules
    WHERE id NOT IN (
      SELECT MAX(id)
      FROM rules
      GROUP BY domain COLLATE NOCASE, COALESCE(container_id, ''), COALESCE(path_pattern, '')
    )
  `);

  // Domains are now stored canonically (lowercase) so the exact lookup and the
  // wildcard match operate on the same form (finding #3). With the old indexes
  // gone and case variants already deduped, this rewrite can no longer collide.
  db.exec('UPDATE rules SET domain = lower(domain) WHERE domain <> lower(domain)');

  // Uniqueness now applies to (domain, container, path) case-insensitively:
  // multiple path rules per domain must be able to coexist.
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_rules_domain_container_path
       ON rules (domain COLLATE NOCASE, COALESCE(container_id, ''), COALESCE(path_pattern, ''))`
  );

  // Seed the global allow rule for huddle's own domain so the sudo-audit
  // forwarder (and any future self-traffic) doesn't auto-create a 'requested'
  // entry every time a fresh DB is used. Path-level enforcement still lives in
  // proxy.ts / api.ts — this only authorises the domain itself.
  db.prepare(
    `INSERT OR IGNORE INTO rules (domain, container_id, status) VALUES ('huddle', NULL, 'allow')`
  ).run();

  // Keep Huddle's own self-traffic rule in a dedicated "huddle" group so it is
  // clearly separated from user/team rules in the portal. Idempotent: the group
  // is created once (unique name) and the seeded rule is filed under it.
  db.prepare(
    `INSERT OR IGNORE INTO firewall_groups (name, description, shared, source)
     VALUES ('huddle', 'Huddle self-traffic (gateway and portal). Managed by Huddle.', 0, 'manual')`
  ).run();
  const huddleGroup = db
    .prepare(`SELECT id FROM firewall_groups WHERE name = 'huddle' COLLATE NOCASE`)
    .get() as { id: number } | undefined;
  if (huddleGroup) {
    db.prepare(
      `UPDATE rules SET group_id = ? WHERE domain = 'huddle' AND container_id IS NULL AND group_id IS NULL`
    ).run(huddleGroup.id);
  }

  db.exec("DELETE FROM audit_log WHERE ts < unixepoch() - 604800");

  const count = (db.prepare("SELECT COUNT(*) as n FROM audit_log").get() as { n: number }).n;
  console.log(`[audit] ${count} entries in audit_log`);

  db.prepare(
    `INSERT INTO audit_log (container_id, domain, port, action, rule_id, method, path, req_headers, req_body, res_status, res_headers, res_body)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(null, 'gateway', null, 'system:start', null, null, null, null, null, null, null, null);
}

// ── Settings ─────────────────────────────────────────────────────────────────

export function getSetting(key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}

export function deleteSetting(key: string): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

// ── Container airlock ────────────────────────────────────────────────────────

export function getAirlocked(name: string): boolean {
  const row = db.prepare(`SELECT airlocked FROM containers WHERE name = ?`)
    .get(name) as { airlocked: number } | undefined;
  return row?.airlocked === 1;
}

export function setAirlocked(name: string, value: boolean): void {
  db.prepare(
    `INSERT INTO containers (name, airlocked) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET airlocked = excluded.airlocked`
  ).run(name, value ? 1 : 0);
}

// ── Docker access grants ─────────────────────────────────────────────────────

export function setGrant(containerId: string, until: number): void {
  db.prepare(`INSERT INTO docker_grants (container_id, until) VALUES (?, ?)
              ON CONFLICT(container_id) DO UPDATE SET until = excluded.until`)
    .run(containerId, until);
}

export function getGrant(containerId: string): { until: number } | null {
  return db.prepare(`SELECT until FROM docker_grants WHERE container_id = ?`)
    .get(containerId) as { until: number } | null;
}

export function deleteGrant(containerId: string): void {
  db.prepare(`DELETE FROM docker_grants WHERE container_id = ?`).run(containerId);
}

// The rights an operator may have granted a container by name and that a new
// container with that name would inherit: a Docker grant, Docker action
// policies and approved host ports. Cleared before an isolated start.
// Sudo grants are left alone: a new container's 'noot' account is always
// created locked, and the row is what lets the sweeper lock an account whose
// grant expired, so deleting it could only leave a live password untracked.
export function clearContainerAuthorizations(containerId: string): void {
  db.transaction(() => {
    for (const table of ['docker_grants', 'docker_action_policies', 'approved_host_ports']) {
      db.prepare(`DELETE FROM ${table} WHERE container_id = ?`).run(containerId);
    }
  })();
}

export function getAllGrants(): Record<string, { until: number }> {
  const rows = db.prepare(`SELECT container_id, until FROM docker_grants`).all() as
    { container_id: string; until: number }[];
  return Object.fromEntries(rows.map((r) => [r.container_id, { until: r.until }]));
}

// ── Ephemeral sudo grants ────────────────────────────────────────────────────
// Mirrors the docker_grants helpers, but separate from them: a sudo grant
// governs the temporary admin password on the 'noot' user inside the container,
// not the socket proxy. No (plaintext or hashed) password is ever stored.

export function setSudoGrant(containerId: string, until: number): void {
  db.prepare(`INSERT INTO sudo_grants (container_id, until) VALUES (?, ?)
              ON CONFLICT(container_id) DO UPDATE SET until = excluded.until`)
    .run(containerId, until);
}

export function getSudoGrant(containerId: string): { until: number } | undefined {
  return db.prepare(`SELECT until FROM sudo_grants WHERE container_id = ?`)
    .get(containerId) as { until: number } | undefined;
}

export function deleteSudoGrant(containerId: string): void {
  db.prepare(`DELETE FROM sudo_grants WHERE container_id = ?`).run(containerId);
}

export function getAllSudoGrants(): Record<string, { until: number }> {
  const rows = db.prepare(`SELECT container_id, until FROM sudo_grants`).all() as
    { container_id: string; until: number }[];
  return Object.fromEntries(rows.map((r) => [r.container_id, { until: r.until }]));
}

// All grants whose until is on or before `nowSec` — the sweeper locks these
// containers and cleans up the row.
export function getExpiredSudoGrants(nowSec: number): string[] {
  const rows = db.prepare(`SELECT container_id FROM sudo_grants WHERE until <= ?`)
    .all(nowSec) as { container_id: string }[];
  return rows.map((r) => r.container_id);
}

// ── Docker action policies (fine-grained permissions per action) ─────────────
// Only explicit overrides are stored in the db; if a row is missing, the default
// from the action catalog (docker-actions.ts) applies.

export function getActionPolicy(containerId: string, action: string): boolean | null {
  const row = db.prepare(
    `SELECT enabled FROM docker_action_policies WHERE container_id = ? AND action = ?`
  ).get(containerId, action) as { enabled: number } | undefined;
  return row ? row.enabled === 1 : null;
}

export function setActionPolicy(containerId: string, action: string, enabled: boolean): void {
  db.prepare(
    `INSERT INTO docker_action_policies (container_id, action, enabled) VALUES (?, ?, ?)
     ON CONFLICT(container_id, action) DO UPDATE SET enabled = excluded.enabled`
  ).run(containerId, action, enabled ? 1 : 0);
}

export function getActionPolicies(containerId: string): Record<string, boolean> {
  const rows = db.prepare(
    `SELECT action, enabled FROM docker_action_policies WHERE container_id = ?`
  ).all(containerId) as { action: string; enabled: number }[];
  return Object.fromEntries(rows.map(r => [r.action, r.enabled === 1]));
}

// ── Audit logging ────────────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _insertAudit: any = null;
function insertAudit() {
  if (!_insertAudit) _insertAudit = db.prepare(
    `INSERT INTO audit_log (container_id, domain, port, action, rule_id, method, path, req_headers, req_body, res_status, res_headers, res_body)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  return _insertAudit;
}

export interface AuditEntry {
  containerId: string | null;
  domain: string;
  port?: number | null;
  action: string;
  ruleId?: number | null;
  method?: string | null;
  path?: string | null;
  reqHeaders?: string | null;
  reqBody?: string | null;
  resStatus?: number | null;
  resHeaders?: string | null;
  resBody?: string | null;
}

// Insert a single audit row. Returns the new row id (or null on error) so an
// in-flight request can be logged immediately and later completed with the
// response via updateAuditResponse.
export function logAudit(entry: AuditEntry): number | null {
  try {
    const info = insertAudit().run(
      entry.containerId ?? null,
      entry.domain,
      entry.port ?? null,
      entry.action,
      entry.ruleId ?? null,
      entry.method ?? null,
      entry.path ?? null,
      entry.reqHeaders ?? null,
      entry.reqBody ?? null,
      entry.resStatus ?? null,
      entry.resHeaders ?? null,
      entry.resBody ?? null,
    );
    return Number(info.lastInsertRowid);
  } catch (err) { console.error('[audit] log failed:', err); return null; }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _updateAudit: any = null;
export interface AuditResponse {
  reqBody?: string | null;
  resStatus?: number | null;
  resHeaders?: string | null;
  resBody?: string | null;
}

// Fill in the response fields (and the now fully buffered req_body) on a
// previously inserted in-flight audit row.
export function updateAuditResponse(id: number, r: AuditResponse): void {
  try {
    if (!_updateAudit) _updateAudit = db.prepare(
      `UPDATE audit_log SET req_body = ?, res_status = ?, res_headers = ?, res_body = ? WHERE id = ?`
    );
    _updateAudit.run(
      r.reqBody ?? null,
      r.resStatus ?? null,
      r.resHeaders ?? null,
      r.resBody ?? null,
      id,
    );
  } catch (err) { console.error('[audit] update failed:', err); }
}

// ── Container credentials ────────────────────────────────────────────────────

export function saveCredentials(containerName: string, password: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO container_credentials (container_id, password) VALUES (?, ?)`
  ).run(containerName, password);
}

export function getCredentials(containerName: string): { password: string; created_at: number } | undefined {
  return db.prepare(
    `SELECT password, created_at FROM container_credentials WHERE container_id = ?`
  ).get(containerName) as { password: string; created_at: number } | undefined;
}

// ── Extension key-value store ────────────────────────────────────────────────

export function getExtValue(extId: string, key: string): string | undefined {
  const row = db.prepare(`SELECT value FROM ext_kv WHERE ext_id = ? AND key = ?`)
    .get(extId, key) as { value: string } | undefined;
  return row?.value;
}

export function setExtValue(extId: string, key: string, value: string): void {
  db.prepare(
    `INSERT INTO ext_kv (ext_id, key, value) VALUES (?, ?, ?)
     ON CONFLICT(ext_id, key) DO UPDATE SET value = excluded.value`
  ).run(extId, key, value);
}

// ── MCP Servers ──────────────────────────────────────────────────────────────

export interface McpServerRow {
  id: string;
  name: string;
  version: string;
  image: string;
  port: number;
  transport: string;
  manifest_json: string;
  container_id: string | null;
  status: string;
  created_at: number;
  updated_at: number;
}

export function getMcpServer(id: string): McpServerRow | undefined {
  return db.prepare(`SELECT * FROM mcp_servers WHERE id = ?`).get(id) as McpServerRow | undefined;
}

export function listMcpServers(): McpServerRow[] {
  return db.prepare(`SELECT * FROM mcp_servers ORDER BY created_at ASC`).all() as McpServerRow[];
}

export function upsertMcpServer(row: McpServerRow): void {
  db.prepare(
    `INSERT INTO mcp_servers (id, name, version, image, port, transport, manifest_json, container_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       version = excluded.version,
       image = excluded.image,
       port = excluded.port,
       transport = excluded.transport,
       manifest_json = excluded.manifest_json,
       container_id = excluded.container_id,
       status = excluded.status,
       updated_at = excluded.updated_at`
  ).run(row.id, row.name, row.version, row.image, row.port, row.transport, row.manifest_json, row.container_id, row.status, row.created_at, row.updated_at);
}

export function deleteMcpServer(id: string): void {
  db.prepare(`DELETE FROM mcp_servers WHERE id = ?`).run(id);
}

export function updateMcpServerStatus(id: string, status: string, containerId: string | null): void {
  db.prepare(
    `UPDATE mcp_servers SET status = ?, container_id = ?, updated_at = unixepoch() WHERE id = ?`
  ).run(status, containerId, id);
}

// ── MCP key-value store (reuses ext_kv with prefix 'mcp-<id>') ──────────────

export function getMcpValue(id: string, key: string): string | undefined {
  return getExtValue('mcp-' + id, key);
}

export function setMcpValue(id: string, key: string, value: string): void {
  setExtValue('mcp-' + id, key, value);
}

export function deleteMcpValues(id: string): void {
  db.prepare(`DELETE FROM ext_kv WHERE ext_id = ?`).run('mcp-' + id);
}

// ── Legacy folder mappings (pre-#98) ─────────────────────────────────────────

// Folder mappings now live in the CLI config file (~/.huddle/config.json) so the
// team can review and hand-edit them — see host-config.ts. The table is no longer
// created for fresh installs; this reader exists only so an install that predates
// #98 can migrate its rows once (settings-migration.ts).
export interface LegacyFolderMappingRow {
  id: number;
  name: string;
  host_path: string;
  volume_name: string;
  container_path: string;
  read_only: number;
  enabled: number;
  sort_order: number;
}

export function readLegacyFolderMappings(): LegacyFolderMappingRow[] {
  const table = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'folder_mappings'"
  ).get();
  if (!table) return [];
  // Columns listed explicitly: the row shape below is what the migration maps,
  // and a `SELECT *` would silently hand it whatever a future column adds.
  return db.prepare(
    `SELECT id, name, host_path, volume_name, container_path, read_only, enabled, sort_order
       FROM folder_mappings ORDER BY sort_order ASC, id ASC`
  ).all() as LegacyFolderMappingRow[];
}

// Validate the update keys of any table against its column allowlist. Pure (no
// DB) so the SQL-injection defense (finding #9) is testable in isolation.
// Returns the allowed keys; throws on any unknown key (fail-closed). Every
// dynamic `UPDATE` in this module funnels its caller-supplied keys through here,
// so the allowlist is the single place that decides what may reach the SQL text.
export function validateUpdateKeys<K extends string>(
  m: object,
  allowed: ReadonlyArray<K>,
  what: string,
): K[] {
  const permitted = allowed as ReadonlyArray<string>;
  const keys = Object.keys(m);
  const unknown = keys.filter(k => !permitted.includes(k));
  if (unknown.length > 0) {
    throw new Error(`unknown ${what} field(s): ${unknown.join(', ')}`);
  }
  return keys.filter((k): k is K => permitted.includes(k));
}

// ── Sandboxes (environment providers) ─────────────────────────────────────────

// Which sandboxes Huddle created, per provider. The provider itself is the
// source of truth for what exists; this table only answers "may Huddle remove
// it?" (docs/host-pipe.md: Huddle only removes sandboxes it created).
export interface SandboxRecord {
  provider: string;
  name: string;
  created_at: number;
}

// Upsert that keeps the identity columns: the provider may already have stored
// the proxy secret for this create.
export function recordSandbox(provider: string, name: string): void {
  db.prepare(
    'INSERT INTO sandboxes (provider, name) VALUES (?, ?) ON CONFLICT(provider, name) DO UPDATE SET created_at = unixepoch()',
  ).run(provider, name);
}

/** Stores (or replaces) a sandbox's proxy identity; also marks it as Huddle's. */
export function saveSandboxIdentity(provider: string, name: string, secretHash: string, specJson: string): void {
  db.prepare(
    `INSERT INTO sandboxes (provider, name, proxy_secret_hash, spec_json) VALUES (?, ?, ?, ?)
     ON CONFLICT(provider, name) DO UPDATE SET created_at = unixepoch(),
       proxy_secret_hash = excluded.proxy_secret_hash, spec_json = excluded.spec_json`,
  ).run(provider, name, secretHash, specJson);
}

/** The sandbox whose proxy secret hashes to `secretHash`, if any. */
export function sandboxByProxySecretHash(provider: string, secretHash: string): string | null {
  const row = db
    .prepare('SELECT name FROM sandboxes WHERE provider = ? AND proxy_secret_hash = ?')
    .get(provider, secretHash) as { name: string } | undefined;
  return row?.name ?? null;
}

export function sandboxProxySecretHash(provider: string, name: string): string | null {
  const row = db
    .prepare('SELECT proxy_secret_hash FROM sandboxes WHERE provider = ? AND name = ?')
    .get(provider, name) as { proxy_secret_hash: string | null } | undefined;
  return row?.proxy_secret_hash ?? null;
}

export function sandboxSpecJson(provider: string, name: string): string | null {
  const row = db
    .prepare('SELECT spec_json FROM sandboxes WHERE provider = ? AND name = ?')
    .get(provider, name) as { spec_json: string | null } | undefined;
  return row?.spec_json ?? null;
}

/** Revokes every proxy secret of a provider (the records themselves stay). */
/** Forgets one sandbox's proxy identity (it stays recorded as Huddle's). */
export function clearSandboxIdentity(provider: string, name: string): void {
  db.prepare('UPDATE sandboxes SET proxy_secret_hash = NULL WHERE provider = ? AND name = ?').run(provider, name);
}

export function clearSandboxIdentities(provider: string): void {
  db.prepare('UPDATE sandboxes SET proxy_secret_hash = NULL WHERE provider = ?').run(provider);
}

export function hasSandbox(provider: string, name: string): boolean {
  return !!db.prepare('SELECT 1 FROM sandboxes WHERE provider = ? AND name = ?').get(provider, name);
}

export function deleteSandbox(provider: string, name: string): void {
  db.prepare('DELETE FROM sandboxes WHERE provider = ? AND name = ?').run(provider, name);
}

export function listSandboxRecords(provider: string): SandboxRecord[] {
  return db.prepare('SELECT provider, name, created_at FROM sandboxes WHERE provider = ? ORDER BY name ASC').all(provider) as SandboxRecord[];
}

// ── Firewall Groups (#69) ─────────────────────────────────────────────────────

export interface FirewallGroup {
  id: number;
  name: string;
  description: string;
  shared: number;
  source: string; // 'manual' | 'startup-folder'
  created_at: number;
  updated_at: number;
}

export interface FirewallGroupWithCount extends FirewallGroup {
  rule_count: number;
}

export function listGroups(): FirewallGroupWithCount[] {
  return db.prepare(
    `SELECT g.id, g.name, g.description, g.shared, g.source, g.created_at, g.updated_at,
            (SELECT COUNT(*) FROM rules r WHERE r.group_id = g.id) AS rule_count
       FROM firewall_groups g
      ORDER BY g.name COLLATE NOCASE ASC`
  ).all() as FirewallGroupWithCount[];
}

export function getGroup(id: number): FirewallGroup | undefined {
  return db.prepare(
    'SELECT id, name, description, shared, source, created_at, updated_at FROM firewall_groups WHERE id = ?'
  ).get(id) as FirewallGroup | undefined;
}

export function getGroupByName(name: string): FirewallGroup | undefined {
  // Columns listed explicitly (as in getGroup above) so the row shape stays tied
  // to FirewallGroup instead of to whatever the table happens to hold.
  return db.prepare(
    'SELECT id, name, description, shared, source, created_at, updated_at FROM firewall_groups WHERE name = ? COLLATE NOCASE'
  ).get(name) as FirewallGroup | undefined;
}

export function createGroup(g: { name: string; description?: string; shared?: number; source?: string }): number {
  const result = db.prepare(
    `INSERT INTO firewall_groups (name, description, shared, source) VALUES (?, ?, ?, ?)`
  ).run(g.name, g.description ?? '', g.shared ?? 0, g.source ?? 'manual');
  return Number(result.lastInsertRowid);
}

// Column allowlist for dynamic updates — keys never come from request input into
// the SQL text (same SQL-injection defense as folder mappings, finding #9).
const FIREWALL_GROUP_COLUMNS: ReadonlyArray<'name' | 'description' | 'shared' | 'source'> = [
  'name', 'description', 'shared', 'source',
];

export function validateGroupKeys(m: object): Array<'name' | 'description' | 'shared' | 'source'> {
  return validateUpdateKeys(m, FIREWALL_GROUP_COLUMNS, 'group');
}

export function updateGroup(
  id: number,
  m: Partial<Pick<FirewallGroup, 'name' | 'description' | 'shared' | 'source'>>,
): void {
  const keys = validateGroupKeys(m);
  if (keys.length === 0) return;
  const fields = [...keys.map((k) => `${k} = ?`), 'updated_at = unixepoch()'].join(', ');
  const values = [...keys.map((k) => (m as Record<string, unknown>)[k]), id];
  db.prepare(`UPDATE firewall_groups SET ${fields} WHERE id = ?`).run(...values);
}

// Deleting a group ungroups its rules (group_id → NULL); the rules themselves
// are kept so an accidental group delete never silently opens/closes traffic.
export function deleteGroup(id: number): void {
  const tx = db.transaction(() => {
    db.prepare('UPDATE rules SET group_id = NULL WHERE group_id = ?').run(id);
    db.prepare('DELETE FROM firewall_groups WHERE id = ?').run(id);
  });
  tx();
}

// ── Environment variable mappings — secrets & runtime state (#108) ────────────
//
// The mapping definitions live in ~/.huddle/config.json (host-config.ts). Only
// what must stay out of a committed file lives here.

/**
 * Store (or replace) the real secret behind a mapping. Never logged. Keyed on the
 * mapping's opaque uid — see the env_mapping_secrets schema for why not the id.
 */
export function setEnvSecret(uid: string, value: string): void {
  db.prepare(
    `INSERT INTO env_mapping_secrets (uid, value, updated_at) VALUES (?, ?, unixepoch())
     ON CONFLICT(uid) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(uid, value);
}

/** The real secret, for the one caller that needs it: building a container's Env. */
export function getEnvSecret(uid: string): string | null {
  if (!uid) return null; // a mapping without a uid owns no secret
  const row = db.prepare('SELECT value FROM env_mapping_secrets WHERE uid = ?')
    .get(uid) as { value: string } | undefined;
  return row?.value ?? null;
}

export function deleteEnvSecret(uid: string): void {
  if (!uid) return;
  db.prepare('DELETE FROM env_mapping_secrets WHERE uid = ?').run(uid);
}

/**
 * Uids of every mapping that has a secret stored. The API answers with membership
 * of this set instead of the value, so the portal can show "set" without the
 * secret ever being serialised into a response.
 */
export function listEnvSecretUids(): Set<string> {
  const rows = db.prepare('SELECT uid FROM env_mapping_secrets').all() as { uid: string }[];
  return new Set(rows.map(r => r.uid));
}

// ── Migration: numeric mapping_id → opaque uid (#108) ────────────────────────

/** A legacy secret row, for the migration to re-key. */
export function readLegacyEnvSecrets(): Array<{ mapping_id: number; value: string }> {
  return db.prepare('SELECT mapping_id, value FROM env_secrets').all() as Array<{ mapping_id: number; value: string }>;
}

/**
 * Copy legacy id-keyed secrets onto their uid, and stamp the uid onto the
 * placeholder bindings that still lack one. `idToUid` comes from the config file,
 * which is the only place that knows which uid belongs to which id.
 *
 * Non-destructive and idempotent: an existing uid-keyed secret is never
 * overwritten, and the legacy rows are left in place (same approach as
 * settings-migration.ts) so a downgrade still finds them.
 */
export function backfillEnvSecretUids(idToUid: ReadonlyMap<number, string>): number {
  if (idToUid.size === 0) return 0;
  const tx = db.transaction(() => {
    let moved = 0;
    const copy = db.prepare(
      `INSERT INTO env_mapping_secrets (uid, value, updated_at)
       SELECT ?, value, updated_at FROM env_secrets WHERE mapping_id = ?
       ON CONFLICT(uid) DO NOTHING`
    );
    const bind = db.prepare('UPDATE env_mapping_containers SET uid = ? WHERE mapping_id = ? AND uid IS NULL');
    for (const [id, uid] of idToUid) {
      moved += copy.run(uid, id).changes;
      bind.run(uid, id);
    }
    return moved;
  });
  return tx();
}

// ── Per-container bookkeeping ────────────────────────────────────────────────

export interface ContainerEnvMapping {
  mapping_id: number;
  /** The mapping's opaque uid — what the placeholder actually resolves through. */
  uid: string;
  /** Only set for a secret mapping: the value the container actually received. */
  placeholder: string | null;
}

// Replace the set recorded for a container, so a container name reused for a new
// container never inherits the previous one's placeholders.
export function setContainerEnvMappings(containerId: string, entries: ContainerEnvMapping[]): void {
  const tx = db.transaction((cid: string, rows: ContainerEnvMapping[]) => {
    db.prepare('DELETE FROM env_mapping_containers WHERE container_id = ?').run(cid);
    const insert = db.prepare(
      'INSERT INTO env_mapping_containers (mapping_id, container_id, placeholder, uid) VALUES (?, ?, ?, ?)'
    );
    for (const r of rows) insert.run(r.mapping_id, cid, r.placeholder, r.uid || null);
  });
  tx(containerId, entries);
}

export function deleteContainerEnvMappings(containerId: string): void {
  db.prepare('DELETE FROM env_mapping_containers WHERE container_id = ?').run(containerId);
}

// Drop every trace of a mapping that no longer exists: its secret, the
// placeholders handed out for it, and any remembered pre-selection. The secret is
// keyed on the uid, the rest on the numeric id, so both are needed.
export function purgeEnvMapping(mappingId: number, uid: string): void {
  const tx = db.transaction((id: number) => {
    if (uid) db.prepare('DELETE FROM env_mapping_secrets WHERE uid = ?').run(uid);
    db.prepare('DELETE FROM env_secrets WHERE mapping_id = ?').run(id);
    db.prepare('DELETE FROM env_mapping_containers WHERE mapping_id = ?').run(id);
    db.prepare('DELETE FROM env_mapping_workspaces WHERE mapping_id = ?').run(id);
  });
  tx(mappingId);
}

/**
 * Housekeeping, driven from the other side: drop the placeholder bindings and
 * remembered selections of every mapping that is NOT in `keepIds`, for entries
 * removed straight out of the hand-editable config.json rather than through the
 * API's delete path.
 *
 * Note this is no longer load-bearing for security. A placeholder resolves only
 * through the mapping's uid (see env_mapping_secrets), and a uid that has left the
 * config can never be re-issued, so a stale binding already resolves to nothing
 * whether or not it is still here. That is deliberate: a reconciliation running
 * unattended at every boot, against a file people edit by hand, should not be the
 * thing standing between a mistake and a leaked credential — and it never deletes
 * a secret.
 *
 * Returns the number of rows removed.
 */
export function purgeOrphanedEnvMappingBindings(keepIds: number[]): number {
  // Integers only, and bound as parameters — the id list is interpolated into the
  // statement as placeholders, never as values.
  const ids = [...new Set(keepIds.filter(n => Number.isInteger(n)))];
  const where = ids.length ? ` WHERE mapping_id NOT IN (${ids.map(() => '?').join(',')})` : '';
  const tx = db.transaction(() => {
    let removed = 0;
    for (const table of ['env_secrets', 'env_mapping_containers', 'env_mapping_workspaces']) {
      removed += db.prepare(`DELETE FROM ${table}${where}`).run(...ids).changes;
    }
    return removed;
  });
  return tx();
}

/**
 * The mapping uid and real secret behind a placeholder, bound to the container
 * that was handed it (the binding principle of token-exchange.ts, finding #12).
 * Returns null — never a value — for an unknown placeholder or another caller.
 * Whether the mapping may be redeemed towards a given host is decided by the
 * caller against the config file; this only answers "whose secret is this".
 *
 * The join goes through the uid, so a binding left behind by a mapping that was
 * removed from config.json finds nothing — and an entry later hand-written with
 * the same numeric id cannot pick this credential up.
 */
export function resolveEnvPlaceholder(
  placeholder: string,
  containerId: string,
): { uid: string; value: string } | null {
  const row = db.prepare(
    `SELECT c.uid AS uid, s.value AS value
       FROM env_mapping_containers c
       JOIN env_mapping_secrets s ON s.uid = c.uid
      WHERE c.placeholder = ? AND c.container_id = ? AND c.uid IS NOT NULL`
  ).get(placeholder, containerId) as { uid: string; value: string } | undefined;
  return row ?? null;
}

// ── Remembered workspace pre-selection ───────────────────────────────────────

export function getRememberedEnvMappings(workspaceDir: string): number[] {
  if (!workspaceDir) return [];
  const rows = db.prepare('SELECT mapping_id FROM env_mapping_workspaces WHERE workspace_dir = ?')
    .all(workspaceDir) as { mapping_id: number }[];
  return rows.map(r => r.mapping_id);
}

// Replaces (does not merge) the remembered selection: unticking a mapping and
// starting again with "remember" on must actually forget it.
export function rememberEnvMappings(workspaceDir: string, mappingIds: number[]): void {
  if (!workspaceDir) return;
  const tx = db.transaction((dir: string, ids: number[]) => {
    db.prepare('DELETE FROM env_mapping_workspaces WHERE workspace_dir = ?').run(dir);
    const insert = db.prepare(
      'INSERT OR IGNORE INTO env_mapping_workspaces (workspace_dir, mapping_id) VALUES (?, ?)'
    );
    for (const id of ids) insert.run(dir, id);
  });
  tx(workspaceDir, mappingIds);
}

// ── Approved Host Ports ───────────────────────────────────────────────────────

export interface ApprovedHostPort {
  id: number;
  container_id: string;
  host_port: number;
  container_port: number;
  protocol: string;
  description: string;
  created_at: number;
}

export function listApprovedHostPorts(containerId: string): ApprovedHostPort[] {
  return db.prepare('SELECT * FROM approved_host_ports WHERE container_id = ? ORDER BY host_port ASC')
    .all(containerId) as ApprovedHostPort[];
}

export function addApprovedHostPort(p: Omit<ApprovedHostPort, 'id' | 'created_at'>): number {
  const result = db.prepare(
    `INSERT INTO approved_host_ports (container_id, host_port, container_port, protocol, description)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(container_id, host_port, protocol) DO UPDATE SET
       container_port = excluded.container_port, description = excluded.description`
  ).run(p.container_id, p.host_port, p.container_port, p.protocol, p.description);
  return Number(result.lastInsertRowid);
}

export function removeApprovedHostPort(id: number): void {
  db.prepare('DELETE FROM approved_host_ports WHERE id = ?').run(id);
}

export function isHostPortApproved(containerId: string, hostPort: number, protocol: string): boolean {
  return !!db.prepare(
    'SELECT id FROM approved_host_ports WHERE container_id = ? AND host_port = ? AND protocol = ?'
  ).get(containerId, hostPort, protocol);
}

// ── SSH relay ports ───────────────────────────────────────────────────────────

export function getSshRelayPort(containerName: string): number | null {
  const row = db.prepare('SELECT port FROM ssh_relays WHERE container_name = ?').get(containerName) as { port: number } | undefined;
  return row?.port ?? null;
}

export function listSshRelayPorts(): { container_name: string; port: number }[] {
  return db.prepare('SELECT container_name, port FROM ssh_relays').all() as { container_name: string; port: number }[];
}

export function setSshRelayPort(containerName: string, port: number): void {
  db.prepare('INSERT INTO ssh_relays (container_name, port) VALUES (?, ?)').run(containerName, port);
}

export function deleteSshRelayPort(containerName: string): void {
  db.prepare('DELETE FROM ssh_relays WHERE container_name = ?').run(containerName);
}

// Docker reports image IDs as sha256:<hex>; Podman may omit the prefix.
const normalizeImageId = (id: string) => id.replace(/^sha256:/, '');

export function recordTrustedImage(imageId: string, trusted: TrustedImage): void {
  db.prepare('INSERT OR REPLACE INTO trusted_images (image_id, kind, layer_version) VALUES (?, ?, ?)')
    .run(normalizeImageId(imageId), trusted.kind, trusted.kind === 'derived' ? trusted.layerVersion : null);
}

export function getTrustedImage(imageId: string): TrustedImage | null {
  const row = db.prepare('SELECT kind, layer_version FROM trusted_images WHERE image_id = ?')
    .get(normalizeImageId(imageId)) as { kind: string; layer_version: string | null } | undefined;
  if (row?.kind === 'snapshot') return { kind: 'snapshot' };
  if (row?.kind === 'derived' && row.layer_version) return { kind: 'derived', layerVersion: row.layer_version };
  return null;
}
