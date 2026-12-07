import { db, getAirlocked } from './db';
import { notifyStateChanged } from './events';

export type RuleStatus = 'allow' | 'deny' | 'requested';

interface RuleRow {
  id: number;
  domain: string;
  status: RuleStatus;
  expires_at: number | null;
  container_id: string | null;
  path_pattern: string | null;
  path_mode: number;
  no_intercept: number;
}

// ── Pure match helpers (no DB) ───────────────────────────────────────────────
// Deliberately decoupled from the DB so they are deterministically testable
// without a running SQLite binding.

// Canonicalize a host to exactly the form in which the downstream (OS resolver,
// SNI, upstream server) will interpret it, so the proxy normalizes in one place
// — at the boundary — and then both matches and forwards on that same value.
// Prevents the parser-differential class (finding #3 and its tail: uppercase,
// IDN/punycode, trailing dot, control chars).
//
// Returns the canonical host (lowercase, punycode, without trailing dot) or
// null when the host is invalid/suspicious (control chars, whitespace, empty or
// unparseable host) — the caller must then fail-closed and reject.
export function canonicalizeHost(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Control chars and whitespace never belong in a host (request smuggling /
  // log injection) — reject them explicitly before parsing.
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  let host: string;
  try {
    // The WHATWG URL parser performs exactly the canonicalization the
    // downstream also does: lowercasing, applying IDNA/punycode, validating the
    // host and normalizing bracketed IPv6. We only feed in the authority.
    host = new URL(`http://${trimmed}`).hostname;
  } catch {
    return null;
  }
  if (!host) return null;
  // Strip one trailing dot (FQDN root): `a.b.` and `a.b` are the same host for
  // DNS/SNI. A double dot at the end is invalid → drop it.
  if (host.endsWith('.') && !host.endsWith('..')) host = host.slice(0, -1);
  return host.toLowerCase();
}

// Normalize a request path to the form in which the upstream will interpret it,
// so path-allowlist matching cannot be bypassed with traversal (finding #7).
// Strategy: drop query/fragment, percent-decode once, and fail-closed reject
// (null) as soon as a `..` segment remains or the encoding is broken. `.`
// segments are folded away. Deliberately NO further canonicalization than that:
// the path we forward stays the original (encoded) bytes, so legitimate
// %-encoded characters are not mangled — we decide on the decoded form, but
// traversal is always blocked, so `..` bytes are never forwarded.
export function normalizePathname(raw: string | null): string | null {
  const input = raw ?? '';
  // Query and fragment are not part of the path; strip them before decoding.
  let p = input.split('#')[0].split('?')[0];
  if (p === '') p = '/';
  let decoded: string;
  try {
    decoded = decodeURIComponent(p);
  } catch {
    // Broken percent-encoding (e.g. `%zz`, `%2`) → fail closed.
    return null;
  }
  const segs = decoded.split('/');
  // Every `..` segment after one decode is traversal — legitimate flows do not
  // need it. Fail closed instead of trying to resolve (which opens double-decode
  // and clamp-to-root variants).
  if (segs.some(s => s === '..')) return null;
  // `.` segments (current directory) are harmless but pollute the match; fold
  // them away. Empty segments (`//`, leading `/`) remain so that a trailing
  // slash is preserved.
  const out = segs.filter(s => s !== '.');
  let result = out.join('/');
  if (!result.startsWith('/')) result = '/' + result;
  return result;
}

// Matches a domain pattern against a host. Exact equality, or a wildcard
// `*.example.com` that matches every subdomain host (but NOT bare `example.com`).
// Deliberately strict: split on dots and compare segment by segment, so
// substring tricks (`evilexample.com`, `a.b.example.com.attacker.com`) fail.
export function matchDomain(pattern: string, host: string): boolean {
  if (!pattern || !host) return false;
  const p = pattern.toLowerCase();
  const h = host.toLowerCase();
  if (p === h) return true;
  if (!p.startsWith('*.')) return false;

  const suffix = p.slice(2).split('.'); // segments after the "*."
  const hostSegs = h.split('.');
  // A wildcard requires at least one subdomain segment before the suffix.
  if (hostSegs.length <= suffix.length) return false;
  const hostSuffix = hostSegs.slice(hostSegs.length - suffix.length);
  return suffix.every((seg, i) => seg === hostSuffix[i]);
}

// Wildcard matching is done with a LINEAR two-pointer scan instead of a RegExp.
// Reason (security, ReDoS): a `*` pattern that goes into `new RegExp` could
// backtrack catastrophically with multiple wildcards. Even if we escape all
// regex metacharacters in the literal parts, a pattern like `/a*a*a*…X` still
// yields the regex `^/a[^/]*a[^/]*a…X$` — multiple adjacent unbounded
// quantifiers that, on a long segment (attacker-controlled request path), blow
// up in polynomial/exponential time and hang the event loop. The glob algorithm
// below is O(n·m) and has no backtracking explosion.

// A token in a compiled pattern: a literal character (string), or a wildcard.
// MID matches a run of characters WITHIN one segment (never crosses `/`); CROSS
// matches everything incl. `/` (for the trailing-prefix semantics).
const MID_STAR = 0;
const CROSS_STAR = 1;
type Token = string | typeof MID_STAR | typeof CROSS_STAR;

function tokenizeMid(literal: string): Token[] {
  const out: Token[] = [];
  for (const ch of literal) out.push(ch === '*' ? MID_STAR : ch);
  return out;
}

// Classic greedy glob match with a single remembered wildcard position → O(n·m),
// no exponential backtracking. A MID_STAR may not eat `/`; a CROSS_STAR may.
function matchTokens(tokens: Token[], str: string): boolean {
  let ti = 0;
  let si = 0;
  let starTi = -1;
  let starCross = false;
  let mark = 0;
  const n = tokens.length;
  const m = str.length;
  while (si < m) {
    if (ti < n && typeof tokens[ti] === 'string' && tokens[ti] === str[si]) {
      ti++;
      si++;
    } else if (ti < n && typeof tokens[ti] !== 'string') {
      starTi = ti;
      starCross = tokens[ti] === CROSS_STAR;
      mark = si;
      ti++;
    } else if (starTi !== -1) {
      // Stretch the last-seen wildcard by one character. A MID_STAR stops at `/`.
      if (!starCross && str[mark] === '/') return false;
      ti = starTi + 1;
      mark++;
      si = mark;
    } else {
      return false;
    }
  }
  while (ti < n && typeof tokens[ti] !== 'string') ti++;
  return ti === n;
}

// Matches a path pattern with `*` wildcards against a path. Semantics:
//   • Every `*` in the MIDDLE of the pattern matches within one segment (does
//     not cross `/`) — exactly what the Azure DevOps case needs
//     (`/_packaging/<random>/…`).
//   • A `*` at the END may cross segment boundaries (prefix match), so `/foo/*`
//     also matches `/foo/a/b`. If there is NO `/` right before that trailing
//     `*`, the rest must be empty or start on a segment boundary (`/safe*`
//     matches `/safe` and `/safe/x`, but NOT `/safe-danger`).
// Consecutive `*` are collapsed into one (`**` ≡ `*`); that is deliberate
// (avoids adjacent wildcards) and semantically insignificant.
function matchWildcardPath(rawPattern: string, path: string): boolean {
  const pattern = rawPattern.replace(/\*+/g, '*');
  if (pattern.endsWith('*')) {
    const core = pattern.slice(0, -1); // pattern without the trailing `*`
    const crossSegment = core === '' || core.endsWith('/');
    if (crossSegment) {
      return matchTokens([...tokenizeMid(core), CROSS_STAR], path);
    }
    // Trailing `*` not on a boundary: rest empty (exact core) OR `/` + anything.
    if (matchTokens(tokenizeMid(core), path)) return true;
    return matchTokens([...tokenizeMid(core), '/', CROSS_STAR], path);
  }
  return matchTokens(tokenizeMid(pattern), path);
}

// Matches a path pattern against a path. A null/empty pattern is a host-only
// rule and matches every path. A pattern may contain `*` wildcards (see
// matchWildcardPath: middle = within one segment, end = prefix match that may
// cross segments). Without `*`, exact equality applies.
//
// The path is normalized first (drop query, one decode, `..` fail-closed) so
// that traversal tricks (`/foo/../secret`, `/foo/..%2fsecret`) do not slip
// through a `/foo/*` allow (finding #7). A path that does not normalize safely
// never matches.
export function matchPath(pattern: string | null, path: string | null): boolean {
  if (pattern === null || pattern === '') return true;
  const reqPath = normalizePathname(path);
  if (reqPath === null) return false; // traversal / broken encoding → fail closed
  if (!pattern.includes('*')) return reqPath === pattern;
  return matchWildcardPath(pattern, reqPath);
}

// Groups a path by its first segment into a prefix pattern, e.g.
// `/api/v1/users?x=1` → `/api/*`. This is the pattern under which an unknown
// subpath of a path-allowlist domain is filed as 'requested'; the operator can
// refine it later into something more specific (`/api/v1/*` or exact `/api/v1/x`).
export function firstSegmentPattern(path: string): string {
  const clean = path.split('?')[0].split('#')[0];
  const segs = clean.split('/').filter(Boolean);
  if (segs.length === 0) return '/*';
  return `/${segs[0]}/*`;
}

let stmts: ReturnType<typeof prepareStmts> | null = null;

function prepareStmts() {
  return {
    // COLLATE NOCASE: the exact-host lookup must be case-insensitive, just like
    // matchDomain (which lowercases both sides). Without this an exact deny rule
    // was bypassed by capitalizing the host differently (finding #3). Domains
    // are moreover stored lowercase (see checkRule + db.ts migration) — this is
    // the belt-and-suspenders SQL side.
    selectPerContainer: db.prepare<[string, string]>(
      `SELECT id, domain, status, expires_at, container_id, path_pattern, path_mode, no_intercept FROM rules WHERE domain = ? COLLATE NOCASE AND container_id = ?`
    ),
    selectGlobal: db.prepare<[string]>(
      `SELECT id, domain, status, expires_at, container_id, path_pattern, path_mode, no_intercept FROM rules WHERE domain = ? COLLATE NOCASE AND container_id IS NULL`
    ),
    selectWildcardPerContainer: db.prepare<[string]>(
      `SELECT id, domain, status, expires_at, container_id, path_pattern, path_mode, no_intercept FROM rules WHERE domain LIKE '*.%' AND container_id = ?`
    ),
    selectWildcardGlobal: db.prepare(
      `SELECT id, domain, status, expires_at, container_id, path_pattern, path_mode, no_intercept FROM rules WHERE domain LIKE '*.%' AND container_id IS NULL`
    ),
    // Host-only "TLS inspection off" rules for one scope plus global. There are
    // few of them, so one query per CONNECT and the domain match in JS.
    selectNoIntercept: db.prepare<[string]>(
      `SELECT domain FROM rules WHERE no_intercept = 1 AND path_pattern IS NULL AND (container_id IS NULL OR container_id = ?)`
    ),
    touchRule: db.prepare<[number]>(
      `UPDATE rules SET last_seen = unixepoch(), request_count = request_count + 1 WHERE id = ?`
    ),
    setLastPath: db.prepare<[string, number]>(
      `UPDATE rules SET last_path = ? WHERE id = ?`
    ),
    insertRequested: db.prepare<[string, string | null]>(
      `INSERT OR IGNORE INTO rules (domain, container_id, status) VALUES (?, ?, 'requested')`
    ),
    insertRequestedPath: db.prepare<[string, string | null, string]>(
      `INSERT OR IGNORE INTO rules (domain, container_id, status, path_pattern) VALUES (?, ?, 'requested', ?)`
    ),
    resetExpired: db.prepare<[number]>(
      `UPDATE rules SET status='requested', updated_at=unixepoch() WHERE id=?`
    ),
  };
}

function s() {
  if (!stmts) stmts = prepareStmts();
  return stmts;
}

type Candidate = RuleRow & { domain_is_wildcard: boolean };

// Specificity of a candidate rule. Higher = more specific = wins. Order:
// per-container > global; exact host > wildcard host; with path > without path.
function specificity(c: Candidate): number {
  let score = 0;
  if (c.container_id !== null) score += 4;
  if (!c.domain_is_wildcard) score += 2;
  if (c.path_pattern !== null && c.path_pattern !== '') score += 1;
  return score;
}

export function checkRule(
  rawDomain: string,
  containerId: string | null,
  path: string | null = null,
): { status: RuleStatus; ruleId: number | null } {
  // Canonicalize the host once at the boundary: lowercase so that exact lookups
  // and wildcard matching operate on the same form (finding #3). The proxy
  // already performs the full punycode/trailing-dot canonicalization via
  // canonicalizeHost; here we lowercase defensively for direct callers/tests.
  const domain = rawDomain.toLowerCase();
  const {
    selectPerContainer, selectGlobal, selectWildcardPerContainer, selectWildcardGlobal,
    touchRule, setLastPath, insertRequested, insertRequestedPath, resetExpired,
  } = s();

  // Collect all candidate rules: exact-host (per-container + global) and
  // wildcard-host (per-container + global). Then filter in TypeScript.
  const candidates: Candidate[] = [];

  const addExact = (rows: RuleRow[]) => {
    for (const r of rows) {
      if (matchPath(r.path_pattern, path)) candidates.push({ ...r, domain_is_wildcard: false });
    }
  };
  const addWildcard = (rows: RuleRow[]) => {
    for (const r of rows) {
      if (matchDomain(r.domain, domain) && matchPath(r.path_pattern, path)) {
        candidates.push({ ...r, domain_is_wildcard: true });
      }
    }
  };

  // Airlock: an isolated container gets NO global-rule fallback. Only its own
  // allow rules count; all other traffic is filed as requested (see the no-match
  // branch at the bottom). The global lookup is skipped.
  const airlocked = containerId ? getAirlocked(containerId) : false;

  if (containerId) {
    addExact(selectPerContainer.all(domain, containerId) as RuleRow[]);
    addWildcard(selectWildcardPerContainer.all(containerId) as RuleRow[]);
  }
  if (!airlocked) {
    addExact(selectGlobal.all(domain) as RuleRow[]);
    addWildcard(selectWildcardGlobal.all() as RuleRow[]);
  }

  if (candidates.length > 0) {
    // Pick the winning rule. A concrete decision (allow/deny) always outranks an
    // unresolved 'requested' placeholder, regardless of host-specificity —
    // otherwise a stale exact-host 'requested' row (auto-created on an earlier
    // block) would shadow a matching wildcard allow and keep the host blocked
    // even after the operator added a covering rule (finding #7). Among concrete
    // rules the most specific wins, and on equal specificity deny beats allow
    // (fail-closed).
    candidates.sort((a, b) => {
      const concrete = (st: RuleStatus) => (st === 'requested' ? 0 : 1);
      const c = concrete(b.status) - concrete(a.status);
      if (c !== 0) return c;
      const d = specificity(b) - specificity(a);
      if (d !== 0) return d;
      const rank = (st: RuleStatus) => (st === 'deny' ? 0 : st === 'allow' ? 1 : 2);
      return rank(a.status) - rank(b.status);
    });
    const best = candidates[0];

    // Path-allowlist mode: a host-only marker rule exists (path_mode=1). If only
    // that marker matched (no more specific path rule), this subpath is still
    // unknown: file it — grouped by the first path segment — as 'requested' so
    // the operator can review it, instead of silently rejecting it. A path rule
    // that does match (allow/deny/requested) is simply honored below.
    const inPathMode = candidates.some(c => c.path_pattern === null && c.path_mode === 1);
    if (inPathMode && path !== null) {
      const hostOnlyBest = best.path_pattern === null || best.path_pattern === '';
      if (hostOnlyBest) {
        // Only the host-only marker matched → unknown subpath: group by the
        // first segment and file it as requested. Keep the full path as a
        // concrete example for the operator.
        const grp = firstSegmentPattern(path);
        const containerForRule = best.container_id;
        const inserted = insertRequestedPath.run(domain, containerForRule, grp);
        if (inserted.changes > 0) notifyStateChanged();
        const created = (containerForRule
          ? (selectPerContainer.all(domain, containerForRule) as RuleRow[])
          : (selectGlobal.all(domain) as RuleRow[])).find(r => r.path_pattern === grp);
        if (created) { setLastPath.run(path, created.id); touchRule.run(created.id); }
        return { status: 'requested', ruleId: created?.id ?? null };
      }
      if (best.status === 'requested') {
        // Existing requested group hit again → refresh the example path.
        setLastPath.run(path, best.id);
        touchRule.run(best.id);
        return { status: 'requested', ruleId: best.id };
      }
      // Otherwise an explicit allow/deny path rule won → normal handling.
    }

    if (best.status === 'allow' && best.expires_at !== null && best.expires_at < Math.floor(Date.now() / 1000)) {
      resetExpired.run(best.id);
      return { status: 'requested', ruleId: null };
    }
    touchRule.run(best.id);
    return { status: best.status, ruleId: best.id };
  }

  // No match → create a host-only requested rule so the operator sees it in the
  // UI. (The path is not recorded: the operator chooses the scope themselves.)
  const inserted = insertRequested.run(domain, containerId);
  if (inserted.changes > 0) notifyStateChanged();
  const created = (containerId
    ? (selectPerContainer.all(domain, containerId) as RuleRow[]).find(r => r.path_pattern === null)
    : (selectGlobal.all(domain) as RuleRow[]).find(r => r.path_pattern === null)) as RuleRow | undefined;
  if (created) {
    touchRule.run(created.id);
  }

  return { status: 'requested', ruleId: created?.id ?? null };
}

// Is this domain in path-allowlist mode? I.e. does a host-only marker rule
// (path_mode=1) exist that applies to this container or globally. The proxy uses
// this at CONNECT (path still encrypted) to allow the HTTPS tunnel anyway, so
// that MITM can see the path and the real enforcement happens per request.
export function isPathMode(domain: string, containerId: string | null): boolean {
  const { selectPerContainer, selectGlobal } = s();
  const rows = [
    ...(containerId ? (selectPerContainer.all(domain, containerId) as RuleRow[]) : []),
    ...(selectGlobal.all(domain) as RuleRow[]),
  ];
  return rows.some(r => r.path_pattern === null && r.path_mode === 1);
}

// Is TLS inspection switched off for this domain? I.e. does a host-only rule with
// no_intercept=1 apply to this container or globally, exactly or via a *. wildcard.
// The proxy then keeps a raw tunnel instead of terminating TLS.
export function isNoIntercept(domain: string, containerId: string | null): boolean {
  const rows = s().selectNoIntercept.all(containerId ?? '') as { domain: string }[];
  return rows.some(r => matchDomain(r.domain, domain));
}

// Ensure a domain is in path-allowlist mode after a path-scoped rule is created.
// A path rule is inert over HTTPS unless a host-only marker (path_pattern IS NULL)
// with path_mode=1 exists: the proxy only sees the host at CONNECT and admits the
// tunnel (so MITM can read the path) only for a path-mode domain. Without the
// marker the CONNECT is refused and the path rule never fires (finding #6a).
// Idempotent: creates the marker, or promotes an existing host-only row to one
// (a stale 'requested' placeholder becomes a default-deny marker; an explicit
// allow/deny keeps its decision).
// `groupId` is passed when the marker is being established as part of applying or
// importing a firewall group: the marker is that group's "blocked at the root"
// row in this scope, so leaving it ungrouped would show the group's path-mode
// domain under "Ungrouped" in the portal (#98).
// `source` must match whatever the caller is inserting its own rows as (e.g.
// 'startup-folder' for a team-folder import). Folder reload only ever deletes
// source='startup-folder' rows (clearFolderManagedRules); a marker created here
// without that source would survive reload after its path rule is removed from
// the JSON, leaving the domain stuck blocked/intercepted with no way to clear it
// from the folder.
export function ensurePathModeMarker(domain: string, containerId: string | null, groupId?: number, source = 'manual'): void {
  const marker = db
    .prepare(
      `SELECT id, status, path_mode, group_id FROM rules WHERE domain = ? COLLATE NOCASE AND COALESCE(container_id, '') = COALESCE(?, '') AND path_pattern IS NULL`
    )
    .get(domain, containerId) as { id: number; status: RuleStatus; path_mode: number; group_id: number | null } | undefined;
  if (!marker) {
    db.prepare(
      `INSERT INTO rules (domain, container_id, status, path_pattern, path_mode, group_id, source) VALUES (?, ?, 'deny', NULL, 1, ?, ?)`
    ).run(domain, containerId, groupId ?? null, source);
    return;
  }
  if (marker.path_mode !== 1) {
    const status = marker.status === 'requested' ? 'deny' : marker.status;
    // Path rules are only enforced on inspected TLS, so path mode turns inspection back on.
    db.prepare(`UPDATE rules SET path_mode = 1, no_intercept = 0, status = ?, updated_at = unixepoch() WHERE id = ?`).run(status, marker.id);
  }
  // Adopt an ungrouped marker into the group, but never move one that already
  // belongs somewhere: an implicit row must not be stolen from another group.
  if (groupId !== undefined && marker.group_id == null) {
    db.prepare(`UPDATE rules SET group_id = ?, updated_at = unixepoch() WHERE id = ?`).run(groupId, marker.id);
  }
}

// After an update or resolve: a rule that now has a path_pattern is a path rule,
// which only fires on inspected TLS. Drop the host-only flags it may still carry
// from before (a path row with no_intercept/path_mode is an invalid combination,
// also for import) and establish the domain's path-mode marker, like a new path rule.
export function settlePathRule(id: number): void {
  const rule = db.prepare(`SELECT domain, container_id, path_pattern, group_id, source FROM rules WHERE id = ?`)
    .get(id) as { domain: string; container_id: string | null; path_pattern: string | null; group_id: number | null; source: string } | undefined;
  if (!rule || rule.path_pattern === null) return;
  db.prepare(`UPDATE rules SET no_intercept = 0, path_mode = 0 WHERE id = ? AND (no_intercept <> 0 OR path_mode <> 0)`).run(id);
  // The marker belongs to whoever owns the path rule (e.g. a team folder), so a
  // folder reload that drops the path rule drops its marker too.
  ensurePathModeMarker(rule.domain, rule.container_id, rule.group_id ?? undefined, rule.source);
}

// ── Operator-created rules (POST /api/rules: portal "Add rule" and `huddle firewall add`) ──

export interface OperatorRuleInput {
  domain: string;
  containerId: string | null;
  status: RuleStatus;
  expiresAt: number | null;
  pathPattern: string | null;
}

// An allow/deny rule with the same (domain, container, path) identity already
// exists. Carries the existing row so the caller can name it instead of
// surfacing SQLite's unique-index message.
export class DuplicateRuleError extends Error {
  constructor(readonly existing: { id: number; domain: string; container_id: string | null; status: RuleStatus; path_pattern: string | null }) {
    const target = existing.path_pattern ? `${existing.domain}${existing.path_pattern}` : existing.domain;
    const scope = existing.container_id ? `for ${existing.container_id}` : 'globally';
    const verb = existing.status === 'requested' ? 'already requested' : `already ${existing.status === 'allow' ? 'allowed' : 'denied'}`;
    super(`${target} is ${verb} ${scope} (rule #${existing.id}). Change or delete that rule instead.`);
    this.name = 'DuplicateRuleError';
  }
}

// Creates an operator rule, or decides a pending request for the same
// (domain, container, path): a container that already hit the domain left a
// 'requested' row with that identity, and adding the rule is then the same as
// approving or denying that request — inserting would trip the unique index.
// Any other existing row is a real duplicate → DuplicateRuleError.
// Returns the id of the created or promoted rule.
export function createOperatorRule(input: OperatorRuleInput): { id: number; promoted: boolean } {
  const { domain, containerId, status, expiresAt, pathPattern } = input;
  return db.transaction(() => {
    const existing = db
      .prepare(
        `SELECT id, domain, container_id, status, path_pattern FROM rules
         WHERE domain = ? COLLATE NOCASE AND COALESCE(container_id, '') = COALESCE(?, '') AND COALESCE(path_pattern, '') = COALESCE(?, '')`
      )
      .get(domain, containerId, pathPattern) as
      | { id: number; domain: string; container_id: string | null; status: RuleStatus; path_pattern: string | null }
      | undefined;

    let id: number;
    let promoted = false;
    if (existing && existing.status === 'requested' && status !== 'requested') {
      db.prepare(`UPDATE rules SET status = ?, expires_at = ?, updated_at = unixepoch() WHERE id = ?`).run(status, expiresAt, existing.id);
      id = existing.id;
      promoted = true;
    } else if (existing) {
      throw new DuplicateRuleError(existing);
    } else {
      const info = db
        .prepare(`INSERT INTO rules (domain, container_id, status, expires_at, path_pattern) VALUES (?, ?, ?, ?, ?)`)
        .run(domain, containerId, status, expiresAt, pathPattern);
      id = Number(info.lastInsertRowid);
    }

    // A global host-only decision supersedes every container's host-only
    // request for the domain; per-domain path rules stay so fine-grained policy
    // can coexist. COLLATE NOCASE: requested rows are stored lowercase
    // (canonicalizeHost), the operator may type mixed case.
    if (containerId === null && pathPattern === null && (status === 'allow' || status === 'deny')) {
      db.prepare(`DELETE FROM rules WHERE domain = ? COLLATE NOCASE AND status = 'requested' AND path_pattern IS NULL`).run(domain);
    }
    // A path-scoped rule is inert over HTTPS unless its domain is in path-mode
    // (finding #6a): establish the host-only path_mode=1 marker so the CONNECT
    // is admitted and the path rule can actually fire.
    if (pathPattern !== null) settlePathRule(id);
    return { id, promoted };
  })();
}
