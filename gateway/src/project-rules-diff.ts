// What a project's huddle.json would change for one devcontainer: the file
// against the rules the container has right now, plus what the user decided
// before (docs/project-file.md). Pure; project-rules.ts does the I/O.

import { fingerprint, type ProjectItem } from './project-file';

export type ChangeKind = 'add' | 'change' | 'remove';
/** The rules source of a rule applied from a project file. */
export const PROJECT_RULE_SOURCE = 'project-file';
export type DecisionState = 'applied' | 'declined' | 'later';

/** The rows of `rules` the diff reads: the container's own and the global ones. */
export interface RuleRow {
  domain: string;
  container_id: string | null;
  path_pattern: string | null;
  status: 'requested' | 'allow' | 'deny';
  path_mode: number;
  no_intercept: number;
  group_id: number | null;
  group_name: string | null;
  source: string;
}

export interface Commit { sha: string; author: string; time: number; summary: string }
/** What the host agent's `project.file` op reports from git (null sha = not committed yet). */
export interface GitInfo {
  lines: (string | null)[];
  commits: Record<string, Commit>;
  last: Commit | null;
  /** The file differs from its last commit. Missing from an older agent: then only lines not committed tell. */
  dirty?: boolean;
}

/** Whether the file has edits that aren't committed: a removed line leaves no trace in `lines`. */
export const isDirty = (git: GitInfo | null): boolean => !!git && (git.dirty ?? git.lines.some((l) => l === null));
/** Who last changed a rule: a commit, or `{ sha: null }` when that is not committed yet. */
export type CommitRef = Commit | { sha: null };

export interface Decision {
  folder: string;
  item_key: string;
  fingerprint: string;
  kind: ChangeKind;
  state: DecisionState;
  entry: ProjectItem;
  commit: CommitRef | null;
  decided_at: number;
}

export interface Change {
  /** Deterministic, so a decision sent back maps onto the recomputed diff. */
  id: string;
  kind: ChangeKind;
  item: ProjectItem;
  /** Fingerprint of what the container has now (change/remove). */
  current?: string;
  commit?: CommitRef | null;
  label: 'new' | 'waiting' | 'declined-earlier';
  /** When the user chose Later. */
  since?: number;
  /** The commit of the version the user declined before. */
  declinedCommit?: CommitRef | null;
  risky?: string;
  note?: string;
  /** Folder of another huddle.json that wants this rule differently. */
  conflict?: string;
  managedBy?: string;
  /** A rule of the container that didn't come from huddle.json (the user's own, or a group's). */
  notFromFile?: boolean;
  /** A path works only with its host in path mode: the id of the host's change that must be applied with it. */
  needs?: string;
}

/** `firewall`: the file lists the firewall rules (`firewall.rules`, even empty); without it, it says nothing about them. */
export interface FileInput { folder: string; items: ProjectItem[]; git: GitInfo | null; firewall: boolean }
export interface FileDiff { folder: string; pending: Change[]; declined: Change[]; managed: Change[]; applied: Decision[] }

const keyOf = (domain: string, path: string | null) => domain.toLowerCase() + (path ?? '');

/** A rules row as the file would write it. */
export function rowFingerprint(r: RuleRow): string {
  return fingerprint({ path: r.path_pattern, action: r.status as 'allow' | 'deny', noIntercept: !!r.no_intercept, pathOnly: r.path_mode === 1 });
}

/** The newest commit among a rule's lines; not committed yet wins, nothing known → undefined. */
export function commitOf(lines: number[], git: GitInfo | null): CommitRef | undefined {
  if (!git || !lines.length) return undefined;
  const shas = lines.map((l) => git.lines[l - 1]);
  if (shas.some((s) => s === null)) return { sha: null };
  return shas.map((s) => s && git.commits[s]).filter((c): c is Commit => !!c).sort((a, b) => b.time - a.time)[0];
}

function risk(kind: ChangeKind, item: ProjectItem, current?: string): string | undefined {
  if (kind === 'remove') return item.action === 'deny' && !item.pathOnly ? 'removes a block' : undefined;
  const flags = [
    item.action === 'allow' && item.host.startsWith('*.') && item.path === null && !item.pathOnly && 'wildcard host',
    item.noIntercept && 'TLS inspection off',
    current === 'deny' && item.action === 'allow' && 'deny → allow',
  ].filter(Boolean);
  return flags.length ? flags.join(', ') : undefined;
}

/** Who manages a row, when it isn't the user's: a firewall group or the team rules folder. */
const managerOf = (r: RuleRow | undefined) =>
  !r ? undefined : r.group_id !== null ? `group ${r.group_name}` : r.source === 'startup-folder' ? 'the team rules folder' : undefined;

/** Pending, declined or managed, by what the user decided on this rule before. Only a Decline of this very version hides it. */
function place(out: FileDiff, change: Change, fp: string, decision: Decision | undefined, managedBy: string | undefined): void {
  // A decision on a rule's removal says nothing about adding it, and the other way round.
  const d = decision && (decision.kind === 'remove') === (change.kind === 'remove') ? decision : undefined;
  const same = d?.fingerprint === fp;
  change.label = d?.state === 'later' && same ? 'waiting' : d?.state === 'declined' ? 'declined-earlier' : 'new';
  if (d?.state === 'later' && same) change.since = d.decided_at;
  if (d?.state === 'declined' && !same) change.declinedCommit = d.commit;
  if (managedBy) out.managed.push({ ...change, managedBy });
  else if (d?.state === 'declined' && same) out.declined.push(change);
  else out.pending.push(change);
}

/**
 * Everything in which the container's own rules and the files differ: a rule of
 * a file the container doesn't have exactly (add/change), and a rule of the
 * container that no file has (remove), whether it came from a file or not. Only
 * when a file lists the firewall rules: a file without `firewall.rules` says
 * nothing about them, so it never asks to remove anything.
 * `complete` is false when a file couldn't be read: then nothing is offered for
 * removal, since that file may have it.
 */
export function diffProjectRules(container: string, files: FileInput[], rows: RuleRow[], decisions: Decision[], complete = true): FileDiff[] {
  const own = new Map(rows.filter((r) => r.container_id === container).map((r) => [keyOf(r.domain, r.path_pattern), r]));
  const global = new Map(rows.filter((r) => r.container_id === null).map((r) => [keyOf(r.domain, r.path_pattern), r]));
  // Every file's fingerprint per key, to spot two files that disagree.
  const wanted = files.map((f) => new Map(f.items.map((i) => [i.key, fingerprint(i)])));
  // Keys keep the path's case (only the host is lowercased), like the items' keys.
  const decided = (folder: string, key: string) => decisions.find((d) => d.folder === folder && d.item_key === key);
  const out: FileDiff[] = files.map((f) => ({ folder: f.folder, pending: [], declined: [], managed: [], applied: [] }));

  files.forEach((f, fi) => {
    // Per host whose own item is offered: its change id, or who manages it. The parser puts a host before its paths.
    const hosts = new Map<string, { id?: string; managedBy?: string }>();
    for (const item of f.items) {
      const fp = fingerprint(item);
      const row = own.get(item.key);
      const live = row && row.status !== 'requested' ? row : undefined;
      const current = live && rowFingerprint(live);
      if (current === fp) continue; // the container has it exactly
      const kind: ChangeKind = live ? 'change' : 'add';
      const g = global.get(item.key);
      const host = item.path === null ? undefined : hosts.get(item.host);
      const change: Change = {
        id: `${kind}:${item.key}:${fp}`,
        kind,
        item,
        current,
        commit: commitOf(item.lines, f.git),
        label: 'new',
        risky: risk(kind, item, current),
        note: row?.status === 'requested' ? 'resolves a pending request'
          : g && g.status !== 'requested' && !item.pathOnly && g.status !== item.action
            ? `your global rule ${g.status === 'deny' ? 'blocks' : 'allows'} this host` : undefined,
        conflict: files.find((_, oi) => oi !== fi && wanted[oi].has(item.key) && wanted[oi].get(item.key) !== fp)?.folder,
        ...(host?.id ? { needs: host.id } : {}),
      };
      const managedBy = host?.managedBy ?? managerOf(live);
      if (item.path === null) hosts.set(item.host, managedBy ? { managedBy } : { id: change.id });
      place(out[fi], change, fp, decided(f.folder, item.key), managedBy);
    }
    // Applied, and the container still has it that way.
    out[fi].applied = decisions.filter((d) => d.folder === f.folder && d.state === 'applied' && d.kind !== 'remove'
      && own.has(d.item_key) && rowFingerprint(own.get(d.item_key)!) === d.fingerprint);
  });

  // Removals: every rule of the container that no file has. Shown with the file it was
  // decided on before, else the first file that lists firewall rules.
  const listing = files.map((f, i) => (f.firewall ? i : -1)).filter((i) => i >= 0);
  if (!complete || !listing.length) return out;
  for (const [key, row] of own) {
    if (row.status === 'requested' || wanted.some((w) => w.has(key))) continue;
    const fi = listing.find((i) => decided(files[i].folder, key)) ?? listing[0];
    const fp = rowFingerprint(row);
    const fromFile = row.source === PROJECT_RULE_SOURCE;
    const item: ProjectItem = {
      key, host: row.domain.toLowerCase(), path: row.path_pattern, action: row.status as 'allow' | 'deny',
      noIntercept: !!row.no_intercept, pathOnly: row.path_mode === 1 && row.path_pattern === null, lines: [],
    };
    place(out[fi], {
      id: `remove:${key}:${fp}`, kind: 'remove', item, current: fp, label: 'new',
      // Who dropped it from the file: its last commit, or not committed yet when the file has
      // uncommitted edits (the removal may be one of them). A rule that never came from a file has none.
      commit: !fromFile ? undefined : isDirty(files[fi].git) ? { sha: null } : files[fi].git?.last ?? undefined,
      risky: risk('remove', item),
      ...(fromFile ? {} : { notFromFile: true }),
    }, fp, decided(files[fi].folder, key), managerOf(row));
  }
  return out;
}
