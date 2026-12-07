// A project's huddle.json rules in the terminal (docs/project-file.md): shows
// what they would change for a devcontainer and asks per change Apply, Decline
// or Later. The gateway decides what the changes are; this only asks and sends
// the choices back.

import { ApiError, get, post } from './api';
import { bold, cyan, dim, green, red, yellow, formatTime, promptKey } from './utils';

export type Choice = 'apply' | 'decline' | 'later';
type Commit = { sha: string; author: string; time: number; summary: string } | { sha: null };
export interface Change {
  id: string;
  kind: 'add' | 'change' | 'remove';
  item: { key: string; host: string; path: string | null; action: 'allow' | 'deny'; pathOnly: boolean; noIntercept: boolean; reason?: string };
  current?: string;
  commit?: Commit | null;
  label: 'new' | 'waiting' | 'declined-earlier';
  since?: number;
  risky?: string;
  note?: string;
  conflict?: string;
  /** A path only works with its host's "only listed paths" change: that change's id. */
  needs?: string;
  /** A rule of the container that didn't come from huddle.json. */
  notFromFile?: boolean;
}
export interface CheckedFile {
  folder: string;
  status: 'none' | 'unavailable' | 'invalid' | 'ok';
  error?: string;
  hash?: string;
  pending: Change[];
  declined: Change[];
  managed: Change[];
  applied: unknown[];
}
export interface DecideFile { folder: string; hash: string; decisions: Record<string, Choice> }
export type Mode = 'ask' | 'apply' | 'decline';

/**
 * Text from the project (a rule's reason, a commit's author and message, a folder)
 * without control characters: escape sequences in it could rewrite what the
 * terminal shows while the user decides on the rules. Tabs and line breaks become spaces.
 */
export const plain = (s: string | null | undefined): string =>
  String(s ?? '').replace(/[\t\n\r]/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '');

const what = (c: Change) => {
  const i = c.item;
  const key = plain(i.key);
  const s = i.pathOnly ? `only listed paths on ${key}` : `${i.action}${i.noIntercept ? ' (no TLS inspection)' : ''}`;
  return c.kind === 'change' ? `${key}  ${plain(c.current)} → ${s}` : i.pathOnly ? s : `${s} ${key}`;
};

/** One change as two or three lines: what, why, who, and what to watch out for. */
export function describeChange(c: Change): string {
  const sign = c.kind === 'add' ? green('+') : c.kind === 'change' ? yellow('~') : red('−');
  const label = c.label === 'waiting' ? `waiting since ${formatTime(c.since ?? 0)}` : c.label !== 'declined-earlier' ? 'new'
    : c.kind === 'remove' ? 'you kept an earlier version of this rule' : 'you declined an earlier version';
  const who = !c.commit ? '' : c.commit.sha === null ? 'not committed yet'
    : `${plain(c.commit.author)} · ${plain(c.commit.sha).slice(0, 7)} · ${plain(c.commit.summary)} · ${formatTime(c.commit.time)}`;
  const removed = c.kind !== 'remove' ? '' : c.notFromFile ? ` ${cyan('[not from huddle.json]')}` : ' (removed from huddle.json)';
  return [
    `  ${sign} ${bold(what(c))}${removed}${c.item.reason ? `  ${plain(c.item.reason)}` : ''}  ${dim(`[${label}]`)}`,
    who && `      ${dim(who)}`,
    [c.risky && yellow(`⚠ ${plain(c.risky)}`), c.note && plain(c.note), c.conflict && `conflicts with ${plain(c.conflict)}/huddle.json`, c.needs && `only together with the host's "only listed paths" change`].filter(Boolean).map((n) => `      ${n}`).join('\n'),
  ].filter(Boolean).join('\n');
}

const KEYS: Record<string, Choice> = { a: 'apply', d: 'decline', l: 'later' };

/** What a rule's settings come down to, as the gateway compares them (gateway/src/project-file.ts). */
const fingerprint = (i: Change['item']) => (i.path === null && i.pathOnly ? 'path-only' : i.action + (i.noIntercept ? ',no-tls' : ''));

/**
 * The user's choices per file. With a flag everything gets that choice, without
 * a terminal everything stays Later; otherwise the user is asked.
 * --apply-project-rules makes the rules match the files, so it also applies what was declined before.
 * Two files that want a rule differently are never settled by "all": that rule waits for the user.
 */
export async function chooseProjectRules(
  files: CheckedFile[],
  opts: { mode: Mode; interactive: boolean; prompt: (q: string) => Promise<string> },
): Promise<DecideFile[]> {
  /** Per rule key: the settings already chosen to apply, from whichever file. */
  const applied = new Map<string, string>();
  const out: DecideFile[] = [];
  const toReview = (f: CheckedFile) => (opts.mode === 'apply' ? [...f.pending, ...f.declined] : f.pending);
  for (const f of files.filter((x) => x.status === 'ok' && toReview(x).length)) {
    const changes = toReview(f);
    console.log(`\n${bold('huddle.json')} ${dim(`(${plain(f.folder)})`)}:${changes.length} rule change${changes.length === 1 ? '' : 's'}`);
    for (const c of changes) console.log(describeChange(c));
    let all: Choice | 'one' | undefined = opts.mode === 'ask' ? undefined : opts.mode;
    if (!all && opts.interactive) {
      const key = await opts.prompt(`  ${cyan('[A]')} apply all  ${cyan('[D]')} decline all  ${cyan('[L]')} all later  ${cyan('[r]')} one by one  ${cyan('[q]')} quit: `);
      if (key.toLowerCase() === 'q') throw new Error('Start cancelled.');
      all = key.toLowerCase() === 'r' ? 'one' : KEYS[key.toLowerCase()] ?? 'later';
    }
    const decisions: Record<string, Choice> = {};
    for (const c of changes) {
      let choice = all === 'one' ? KEYS[(await opts.prompt(`  ${what(c)}: ${cyan('[a]')}pply ${cyan('[d]')}ecline ${cyan('[l]')}ater: `)).toLowerCase()] ?? 'later' : all;
      if (choice === 'apply') {
        const fp = fingerprint(c.item);
        const other = applied.get(c.item.key);
        // Another file wants this rule differently: "apply all" doesn't pick one, the user does.
        if (all !== 'one' && c.conflict) {
          console.log(yellow(`  [!] ${plain(c.item.key)}: not applied, huddle.json in ${plain(c.conflict)} wants it differently; choose one with \`huddle project-rules\``));
          choice = 'later';
        } else if (other !== undefined && other !== fp) {
          console.log(yellow(`  [!] ${plain(c.item.key)}: not applied, you already applied the other file's version`));
          choice = 'later';
        } else {
          applied.set(c.item.key, fp);
        }
      }
      if (choice) decisions[c.id] = choice;
    }
    // A path without its host's path mode isn't applied: it waits with the host.
    for (const c of changes) if (c.needs && decisions[c.id] === 'apply' && decisions[c.needs] !== 'apply') decisions[c.id] = 'later';
    // A declined change is only sent when it is applied now: anything else would undo the Decline.
    for (const c of f.declined) if (decisions[c.id] !== 'apply') delete decisions[c.id];
    out.push({ folder: f.folder, hash: f.hash!, decisions });
  }
  return out;
}

/**
 * Checks the folders' huddle.json for `container` and asks about the changes.
 * Notes on files that can't be read; never stops a start for them.
 */
export async function reviewProjectRules(container: string, folders: string[], mode: Mode): Promise<DecideFile[]> {
  let files: CheckedFile[];
  try {
    ({ files } = await post<{ files: CheckedFile[] }>('/api/project-rules/check', { container, folders }));
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return []; // a gateway from before huddle.json
    throw err;
  }
  for (const f of files) {
    if (f.status === 'unavailable') console.log(yellow(`[!] Couldn't check huddle.json in ${plain(f.folder)}: ${plain(f.error)}`));
    if (f.status === 'invalid') console.log(red(`[!] huddle.json in ${plain(f.folder)} has an error, its rules are not offered: ${plain(f.error)}`));
  }
  const interactive = !!process.stdin.isTTY;
  const pending = files.reduce((n, f) => n + (f.status === 'ok' ? f.pending.length : 0), 0);
  if (pending && !interactive && mode === 'ask') {
    console.log(yellow(`[!] ${pending} huddle.json rule change(s) waiting; review them in the portal or run \`huddle project-rules ${container}\` in a terminal.`));
  }
  return chooseProjectRules(files, { mode, interactive, prompt: promptKey });
}

/** `huddle project-rules [container]`: review a running container's huddle.json again (e.g. after a git pull). */
export async function runProjectRules(container: string | undefined, mode: Mode): Promise<void> {
  const containers = await get<{ name: string; workspacePath: string; mounts?: { hostPath: string }[] }[]>('/api/docker/containers');
  const c = container ? containers.find((x) => x.name === container) : containers.length === 1 ? containers[0] : undefined;
  if (!c) throw new Error(container ? `No devcontainer named ${container}.` : 'Name the devcontainer: huddle project-rules <container>');
  const folders = c.mounts?.length ? c.mounts.map((m) => m.hostPath) : c.workspacePath ? [c.workspacePath] : [];
  if (!folders.length) throw new Error(`${c.name} has no project folder.`);
  const files = await reviewProjectRules(c.name, folders, mode);
  if (!files.length) {
    console.log(green('[OK] Nothing to review: the container has what huddle.json asks for (or you decided on it).'));
    return;
  }
  const r = await post<{ applied: number; declined: number; later: number }>('/api/project-rules/decide', { container: c.name, files });
  console.log(green(`[OK] ${r.applied} applied, ${r.declined} declined, ${r.later} later.`));
}
