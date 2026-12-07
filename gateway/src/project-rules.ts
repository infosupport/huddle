// The project file's firewall rules for one devcontainer (docs/project-file.md):
// reads huddle.json through the host pipe, shows what it would change
// (project-rules-diff.ts) and applies only what the user chose. The gateway
// re-reads and re-diffs on every decision: rule content never comes from the client.

import crypto from 'crypto';
import type { FastifyInstance } from 'fastify';
import { db, logAudit } from './db';
import { notifyStateChanged } from './events';
import { ensurePathModeMarker } from './rules';
import { hostPipe, HostPipe, HostPipeError } from './host-pipe';
import { normalizeHostPath, hostPathError, huddleHomeMountError } from './host-path';
import { fingerprint, parseProjectFile, ProjectFileError, type ProjectItem } from './project-file';
import { diffProjectRules, isDirty, PROJECT_RULE_SOURCE, type Change, type Decision, type FileDiff, type GitInfo, type RuleRow } from './project-rules-diff';

export { PROJECT_RULE_SOURCE };
type Pipe = Pick<HostPipe, 'call'>;
export type Choice = 'apply' | 'decline' | 'later';
export interface DecideFile { folder: string; hash: string; decisions?: Record<string, Choice> }

export class ProjectRulesError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

interface ReadFile {
  folder: string;
  status: 'none' | 'unavailable' | 'invalid' | 'ok';
  error?: string;
  hash?: string;
  skipped?: string[];
  items?: ProjectItem[];
  firewall?: boolean;
  git?: GitInfo | null;
}

const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MAX_FOLDERS = 20;
const CHOICES = new Set(['apply', 'decline', 'later']);
// The agent runs up to three git commands of at most 5 s each, on top of reading the file.
const READ_TIMEOUT_MS = 30_000;

function checkContainer(name: unknown): string {
  if (typeof name !== 'string' || !CONTAINER_RE.test(name)) throw new ProjectRulesError(400, 'invalid_request', 'container must be a container name');
  return name;
}

function checkFolder(raw: unknown): string {
  const folder = normalizeHostPath(typeof raw === 'string' ? raw : '');
  const problem = hostPathError(folder) ?? huddleHomeMountError(folder, true);
  if (problem) throw new ProjectRulesError(400, 'invalid_request', `folder ${problem}: "${String(raw)}"`);
  return folder;
}

function checkList<T>(list: unknown, what: string): T[] {
  if (!Array.isArray(list) || list.length > MAX_FOLDERS) throw new ProjectRulesError(400, 'invalid_request', `${what} must be a list of at most ${MAX_FOLDERS}`);
  return list;
}

/** Each folder once: a folder listed twice would be read, applied and counted twice. */
function checkUnique(folders: string[]): string[] {
  if (new Set(folders.map((f) => f.toLowerCase())).size !== folders.length) {
    throw new ProjectRulesError(400, 'invalid_request', 'a folder is listed more than once');
  }
  return folders;
}

async function readFile(pipe: Pipe, folder: string): Promise<ReadFile> {
  let reply: { text?: unknown; git?: GitInfo | null } | null;
  try {
    reply = await pipe.call('project.file', { cwd: folder }, { timeoutMs: READ_TIMEOUT_MS });
  } catch (err) {
    if (!(err instanceof HostPipeError)) throw err;
    // The file is there but can't be used (too large, not a regular file): an error in the file.
    if (err.code === 'bad_file') return { folder, status: 'invalid', error: err.message };
    const error = err.code === 'unknown_op' ? 'the Huddle CLI on this machine is too old to read huddle.json; update it' : err.message;
    return { folder, status: 'unavailable', error };
  }
  if (reply?.text === null) return { folder, status: 'none' };
  if (typeof reply?.text !== 'string') return { folder, status: 'unavailable', error: 'the host agent sent no file text' };
  const hash = crypto.createHash('sha256').update(reply.text).digest('hex');
  try {
    return { folder, status: 'ok', hash, ...parseProjectFile(reply.text), git: reply.git ?? null };
  } catch (err) {
    if (err instanceof ProjectFileError) return { folder, status: 'invalid', hash, error: err.message };
    throw err;
  }
}

function loadRows(container: string): RuleRow[] {
  return db.prepare(
    `SELECT r.domain, r.container_id, r.path_pattern, r.status, r.path_mode, r.no_intercept, r.group_id, r.source, g.name AS group_name
       FROM rules r LEFT JOIN firewall_groups g ON g.id = r.group_id
      WHERE r.container_id = ? OR r.container_id IS NULL`,
  ).all(container) as RuleRow[];
}

function loadDecisions(container: string): Decision[] {
  const rows = db.prepare(
    `SELECT folder, item_key, fingerprint, kind, state, entry, commit_info, decided_at
       FROM project_rule_decisions WHERE container_name = ?`,
  ).all(container) as { folder: string; item_key: string; fingerprint: string; kind: Decision['kind']; state: Decision['state']; entry: string; commit_info: string | null; decided_at: number }[];
  return rows.map(({ commit_info, entry, ...r }) => ({ ...r, entry: JSON.parse(entry), commit: commit_info ? JSON.parse(commit_info) : null }));
}

function diff(container: string, files: ReadFile[]): FileDiff[] {
  const ok = files.filter((f) => f.status === 'ok').map((f) => ({ folder: f.folder, items: f.items!, git: f.git ?? null, firewall: !!f.firewall }));
  // A file that couldn't be read may have any rule: then nothing is offered for removal.
  const complete = files.every((f) => f.status === 'ok' || f.status === 'none');
  return diffProjectRules(container, ok, loadRows(container), loadDecisions(container), complete);
}

/** Puts one change into the container's rules, as an ordinary per-container rule. */
function applyChange(container: string, c: Change): void {
  const { host, path, action, noIntercept, pathOnly } = c.item;
  const where = `domain = ? COLLATE NOCASE AND container_id = ? AND COALESCE(path_pattern, '') = ?`;
  if (c.kind === 'remove') {
    db.prepare(`DELETE FROM rules WHERE ${where}`).run(host, container, path ?? '');
    // Without its path-mode host, a path rule does nothing: the file's own path rules for the host go too.
    if (pathOnly) {
      db.prepare(`DELETE FROM rules WHERE domain = ? COLLATE NOCASE AND container_id = ? AND path_pattern IS NOT NULL AND source = ?`)
        .run(host, container, PROJECT_RULE_SOURCE);
    }
    return;
  }
  if (!pathOnly) {
    const updated = db.prepare(
      `UPDATE rules SET status = ?, no_intercept = ?, path_mode = 0, expires_at = NULL, source = ?, updated_at = unixepoch() WHERE ${where}`,
    ).run(action, noIntercept ? 1 : 0, PROJECT_RULE_SOURCE, host, container, path ?? '');
    if (updated.changes === 0) {
      db.prepare(`INSERT INTO rules (domain, container_id, status, path_pattern, no_intercept, source) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(host, container, action, path, noIntercept ? 1 : 0, PROJECT_RULE_SOURCE);
    }
  }
  // Path rules only work with the host in path mode (rules.ts); a path-only host is just that.
  if (pathOnly || path !== null) ensurePathModeMarker(host, container, undefined, PROJECT_RULE_SOURCE);
}

function saveDecision(container: string, folder: string, c: Change, state: 'applied' | 'declined' | 'later'): void {
  // Later again on the same version keeps its date: "waiting since".
  db.prepare(
    `INSERT INTO project_rule_decisions (container_name, folder, item_key, fingerprint, kind, state, entry, commit_info)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (container_name, folder, item_key) DO UPDATE SET
       decided_at = CASE WHEN state = excluded.state AND fingerprint = excluded.fingerprint AND kind = excluded.kind
                         THEN decided_at ELSE unixepoch() END,
       fingerprint = excluded.fingerprint, kind = excluded.kind, state = excluded.state,
       entry = excluded.entry, commit_info = excluded.commit_info`,
  ).run(container, folder, c.item.key, fingerprint(c.item), c.kind, state, JSON.stringify(c.item), c.commit ? JSON.stringify(c.commit) : null);
}

/** Drops decisions on rules that are neither in the file nor in the container anymore: nothing reads them. */
function pruneDecisions(container: string, folder: string, items: ProjectItem[]): void {
  const rows = db.prepare(`SELECT domain, path_pattern FROM rules WHERE container_id = ?`).all(container) as { domain: string; path_pattern: string | null }[];
  const keep = new Set([...items.map((i) => i.key), ...rows.map((r) => r.domain.toLowerCase() + (r.path_pattern ?? ''))]);
  const del = db.prepare(`DELETE FROM project_rule_decisions WHERE container_name = ? AND folder = ? AND item_key = ?`);
  const keys = db.prepare(`SELECT item_key FROM project_rule_decisions WHERE container_name = ? AND folder = ?`).all(container, folder) as { item_key: string }[];
  for (const { item_key } of keys) if (!keep.has(item_key)) del.run(container, folder, item_key);
}

/** What each folder's huddle.json would change for `container`, and what was decided before. Read-only. */
export async function checkProjectRules(container: unknown, folders: unknown, pipe: Pipe = hostPipe) {
  const name = checkContainer(container);
  const files = await Promise.all(checkUnique(checkList(folders, 'folders').map(checkFolder)).map((f) => readFile(pipe, f)));
  const diffs = diff(name, files);
  return files.map(({ folder, status, error, hash, skipped, git }) => ({
    folder, status, error, hash, skipped, lastCommit: git?.last ?? null,
    // The file has edits after its last commit: its "last change" isn't all there is.
    uncommitted: isDirty(git ?? null),
    ...(diffs.find((d) => d.folder === folder) ?? { pending: [], declined: [], managed: [], applied: [] }),
  }));
}

/**
 * Applies what the user chose for each pending change; anything not chosen stays
 * Later. Refused (409) when a file changed since the user saw it.
 */
export async function decideProjectRules(container: unknown, files: unknown, pipe: Pipe = hostPipe) {
  const name = checkContainer(container);
  const input = checkList<DecideFile>(files, 'files').map((f) => ({ ...f, folder: checkFolder(f?.folder) }));
  checkUnique(input.map((f) => f.folder));
  const read = await Promise.all(input.map((f) => readFile(pipe, f.folder)));
  read.forEach((f, i) => {
    if (f.status === 'unavailable') {
      throw new ProjectRulesError(503, 'unavailable', `Couldn't read huddle.json in ${f.folder} to apply your choices: ${f.error}`);
    }
    if (f.status !== 'ok' || f.hash !== input[i].hash) {
      throw new ProjectRulesError(409, 'file_changed', `huddle.json in ${f.folder} changed since it was checked; check it again`);
    }
  });

  // Pending changes not chosen stay Later; a declined one changes only when chosen ("apply now").
  const chosen = diff(name, read).flatMap((d, i) => {
    const picked = input[i].decisions ?? {};
    return [
      ...d.pending.map((c) => ({ folder: d.folder, c, choice: picked[c.id] ?? 'later' })),
      ...d.declined.filter((c) => picked[c.id]).map((c) => ({ folder: d.folder, c, choice: picked[c.id] })),
    ];
  });
  // Two files may agree on a rule; applying both versions of a rule they disagree on is refused.
  const applying = new Map<string, string>();
  const applied = new Set(chosen.filter((x) => x.choice === 'apply').map((x) => `${x.folder}\n${x.c.id}`));
  for (const { folder, c, choice } of chosen) {
    if (!CHOICES.has(choice)) throw new ProjectRulesError(400, 'invalid_request', `unknown choice "${String(choice)}"`);
    if (choice !== 'apply') continue;
    const fp = fingerprint(c.item);
    if ((applying.get(c.item.key) ?? fp) !== fp) {
      throw new ProjectRulesError(400, 'conflict', `${c.item.key}: two huddle.json files want this differently; apply only one`);
    }
    applying.set(c.item.key, fp);
    if (c.needs && !applied.has(`${folder}\n${c.needs}`)) {
      throw new ProjectRulesError(400, 'invalid_request', `${c.item.key} needs ${c.item.host}'s "only listed paths" change applied too`);
    }
  }

  db.transaction(() => {
    for (const { folder, c, choice } of chosen) {
      if (choice === 'apply') applyChange(name, c);
      saveDecision(name, folder, c, choice === 'apply' ? 'applied' : choice === 'decline' ? 'declined' : 'later');
    }
    for (const f of read) pruneDecisions(name, f.folder, f.items!);
  })();
  for (const { folder, c, choice } of chosen.filter((x) => x.choice === 'apply')) {
    const commit = c.commit ? (c.commit.sha ?? 'not committed') : 'no git';
    logAudit({ containerId: name, domain: c.item.host, action: 'project-rules:apply', path: `${c.kind} ${c.item.key} (${fingerprint(c.item)}) from ${folder}/huddle.json @ ${commit}` });
  }
  if (chosen.some((x) => x.choice === 'apply')) notifyStateChanged();
  const count = (choice: Choice) => chosen.filter((x) => x.choice === choice).length;
  return { applied: count('apply'), declined: count('decline'), later: count('later') };
}

/**
 * The container's own rules and huddle.json decisions as they are now. The returned
 * function puts them back: a start applies the chosen changes before it creates the
 * container, and when that creation fails the choices mustn't stay behind without it.
 */
export function snapshotProjectRules(container: string): () => void {
  const rules = db.prepare(`SELECT * FROM rules WHERE container_id = ?`).all(container) as Record<string, unknown>[];
  const decisions = db.prepare(`SELECT * FROM project_rule_decisions WHERE container_name = ?`).all(container) as Record<string, unknown>[];
  // The column names come from the rows SQLite just returned, never from a request;
  // checked anyway, since they end up in the SQL text.
  const put = (table: 'rules' | 'project_rule_decisions', rows: Record<string, unknown>[]) => {
    for (const r of rows) {
      const cols = Object.keys(r);
      if (!cols.every((c) => /^[a-z_][a-z0-9_]*$/i.test(c))) throw new Error(`unexpected column name in ${table}`);
      db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => r[c]));
    }
  };
  return () => {
    db.transaction(() => {
      db.prepare(`DELETE FROM rules WHERE container_id = ?`).run(container);
      db.prepare(`DELETE FROM project_rule_decisions WHERE container_name = ?`).run(container);
      put('rules', rules);
      put('project_rule_decisions', decisions);
    })();
    logAudit({ containerId: container, domain: '', action: 'project-rules:rollback', path: 'the start failed; the huddle.json changes applied for it were undone' });
    notifyStateChanged();
  };
}

export function sendProjectRulesError(reply: { code(n: number): { send(b: unknown): unknown } }, err: unknown) {
  if (err instanceof ProjectRulesError) return reply.code(err.status).send({ error: err.code, message: err.message });
  throw err;
}

export function registerProjectRulesRoutes(app: FastifyInstance, pipe: Pipe = hostPipe): void {
  app.post<{ Body: { container?: string; folders?: string[] } }>('/api/project-rules/check', async (req, reply) => {
    try {
      return { files: await checkProjectRules(req.body?.container, req.body?.folders, pipe) };
    } catch (err) {
      return sendProjectRulesError(reply, err);
    }
  });
  app.post<{ Body: { container?: string; files?: DecideFile[] } }>('/api/project-rules/decide', async (req, reply) => {
    try {
      return await decideProjectRules(req.body?.container, req.body?.files, pipe);
    } catch (err) {
      return sendProjectRulesError(reply, err);
    }
  });
}
