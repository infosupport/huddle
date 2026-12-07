// The project file: `huddle.json` in a project's root, in git, shared by the
// team (docs/project-file.md). Pure: parses and validates the text fail-closed
// and turns its firewall rules into items, one per (host, path), that compare
// 1:1 with rows of the `rules` table. Nothing here touches the DB or the host.

export type RuleAction = 'allow' | 'deny';

/** One rule of the file as Huddle compares it: a host, or one allowed path on a host. */
export interface ProjectItem {
  /** host + path (host lowercase): the same identity as a rules row. */
  key: string;
  host: string;
  path: string | null;
  action: RuleAction;
  noIntercept: boolean;
  /** Host item of a rule with `paths`: only the listed paths are allowed. */
  pathOnly: boolean;
  reason?: string;
  /** The file's lines (1-based) that make up this rule: what git blame is asked about. */
  lines: number[];
}

export class ProjectFileError extends Error {}

export const MAX_RULES = 500;
const MAX_PATHS = 50;
const TOP_LEVEL = new Set(['$schema', 'version', 'firewall']);
const RULE_FIELDS = new Set(['host', 'action', 'paths', 'tlsInspection', 'reason']);
// An exact host or a `*.` wildcard of one; no bare `*`, scheme, port or path.
const HOST_RE = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
// eslint-disable-next-line no-control-regex
const PATH_RE = /^\/[^\s\u0000-\u001f\u007f]{0,511}$/;

/** What a rule's settings come down to; equal fingerprints = the same rule. */
export function fingerprint(r: Pick<ProjectItem, 'path' | 'action' | 'noIntercept' | 'pathOnly'>): string {
  if (r.path === null && r.pathOnly) return 'path-only';
  return r.action + (r.noIntercept ? ',no-tls' : '');
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function unknownField(obj: Record<string, unknown>, allowed: Set<string>, where: string): void {
  const extra = Object.keys(obj).find((k) => !allowed.has(k));
  if (extra !== undefined) throw new ProjectFileError(`${where}: unknown field "${extra}"`);
}

/**
 * The lines of each object in `firewall.rules`, in order, keeping only lines
 * with content (a `"`), so a moved brace doesn't make a rule look changed.
 * Follows the keys at each depth, so a `rules` elsewhere doesn't count, and a
 * repeated key takes the last one, as JSON.parse does.
 */
function ruleLines(text: string): number[][] {
  const all = text.split('\n');
  const keys: string[] = [];
  let out: number[][] = [];
  let depth = 0;
  let line = 1;
  let start = 0;
  let str = '';
  const inRules = () => depth === 3 && keys[1] === 'firewall' && keys[2] === 'rules';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') line++;
    else if (ch === '"') {
      const from = i + 1;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      str = text.slice(from, i);
    } else if (ch === ':') keys[depth] = str;
    else if (ch === '{' || ch === '[') {
      if (inRules()) start = line;
      else if (ch === '[' && depth === 2 && keys[1] === 'firewall' && keys[2] === 'rules') out = [];
      keys[++depth] = '';
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (ch === '}' && inRules()) out.push(Array.from({ length: line - start + 1 }, (_, k) => start + k).filter((l) => all[l - 1].includes('"')));
    }
  }
  return out;
}

function parseRule(raw: unknown, where: string, lines: number[]): ProjectItem[] {
  if (!isObject(raw)) throw new ProjectFileError(`${where}: must be an object`);
  unknownField(raw, RULE_FIELDS, where);
  const host = typeof raw.host === 'string' ? raw.host.toLowerCase() : '';
  if (host.length > 253 || !HOST_RE.test(host)) {
    throw new ProjectFileError(`${where}: host must be a host name or *.domain, without scheme, port or path`);
  }
  const { action, paths, tlsInspection, reason } = raw;
  if (action !== 'allow' && action !== 'deny') throw new ProjectFileError(`${where}: action must be "allow" or "deny"`);
  if (tlsInspection !== undefined && typeof tlsInspection !== 'boolean') throw new ProjectFileError(`${where}: tlsInspection must be true or false`);
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > 200)) {
    throw new ProjectFileError(`${where}: reason must be text of at most 200 characters`);
  }
  if (paths !== undefined) {
    if (action !== 'allow') throw new ProjectFileError(`${where}: paths only go with "allow"`);
    if (!Array.isArray(paths) || !paths.length || paths.length > MAX_PATHS || !paths.every((p) => typeof p === 'string' && PATH_RE.test(p))) {
      throw new ProjectFileError(`${where}: paths must be 1 to ${MAX_PATHS} paths that start with "/"`);
    }
    if (tlsInspection === false) throw new ProjectFileError(`${where}: tlsInspection can't be off with paths (paths need inspection)`);
  }
  const base = { host, action: action as RuleAction, reason: reason as string | undefined, lines, noIntercept: false, pathOnly: false };
  if (!paths) return [{ ...base, key: host, path: null, noIntercept: tlsInspection === false }];
  return [
    { ...base, key: host, path: null, pathOnly: true },
    ...[...new Set(paths as string[])].map((p) => ({ ...base, key: host + p, path: p, action: 'allow' as const })),
  ];
}

/**
 * Parses huddle.json. Throws ProjectFileError naming what is wrong; nothing of a bad file is used.
 * `firewall`: whether the file lists the firewall rules at all. Without `firewall.rules` it says
 * nothing about them; with it, even `[]`, that list is all the container should have.
 */
export function parseProjectFile(text: string): { items: ProjectItem[]; skipped: string[]; firewall: boolean } {
  // A UTF-8 byte order mark, as Windows PowerShell 5.1 (`-Encoding UTF8`) writes one: not part of the JSON.
  // It takes no line of its own, so the rule lines for git blame stay the same.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (err: any) {
    throw new ProjectFileError(`not valid JSON: ${err.message}`);
  }
  if (!isObject(root)) throw new ProjectFileError('must be a JSON object');
  if (typeof root.version === 'number' && root.version > 1) {
    throw new ProjectFileError(`made for a newer Huddle (version ${root.version}); update Huddle to use it`);
  }
  if (root.version !== 1) throw new ProjectFileError('version must be 1');
  const skipped = Object.keys(root).filter((k) => !TOP_LEVEL.has(k));
  // Left out, it says nothing about the firewall; `null` is no object, like `"rules": null`.
  const firewall = 'firewall' in root ? root.firewall : {};
  if (!isObject(firewall)) throw new ProjectFileError('firewall must be an object');
  unknownField(firewall, new Set(['rules']), 'firewall');
  if (!('rules' in firewall)) return { items: [], skipped, firewall: false };
  const { rules } = firewall;
  if (!Array.isArray(rules) || rules.length > MAX_RULES) throw new ProjectFileError(`firewall.rules must be a list of at most ${MAX_RULES} rules`);

  const lines = ruleLines(text);
  const hosts = new Set<string>();
  const items = rules.flatMap((raw, i) => {
    const where = `firewall.rules[${i}]`;
    const parsed = parseRule(raw, where, lines[i] ?? []);
    if (hosts.has(parsed[0].host)) throw new ProjectFileError(`${where}: host ${parsed[0].host} is listed more than once`);
    hosts.add(parsed[0].host);
    return parsed;
  });
  return { items, skipped, firewall: true };
}
