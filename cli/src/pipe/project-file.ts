// `project.file`: a project folder's huddle.json (its shared firewall rules) and
// who changed which line, for the gateway to show the changes before the user
// applies them (docs/project-file.md). Only that one file; git runs here with
// fixed arguments, never with anything from the request but the checked folder.

import { readFolderFile, resolveBin, execTool, checkToolCwd } from './tools';
import { CONFIG_DIR } from '../config';
import { PipeError } from './protocol';

export const PROJECT_FILE = 'huddle.json';
export const MAX_PROJECT_FILE_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 5_000;
const ZERO_SHA = /^0{40}$/;
const MAX_MATCH_CELLS = 4_000_000;

// The folder may be one a devcontainer could write to (a folder that wasn't a
// repo is mounted as is), so its repo config is untrusted: git must not run a
// program from it. Only the committed file is blamed, without textconv: no
// clean filter and no index refresh (fsmonitor). No signature checks, no
// network (lazy fetches of a partial clone), no pager.
const GIT_ARGS = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'protocol.allow=never'];
const GIT_ENV = { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

export interface Commit { sha: string; author: string; time: number; summary: string }
export interface GitInfo {
  /** Per line of the file (index 0 = line 1): the commit that last changed it, null = not committed yet. */
  lines: (string | null)[];
  commits: Record<string, Commit>;
  /** The last commit that touched the file, null when it was never committed. */
  last: Commit | null;
  /**
   * The file differs from the committed one (line endings aside), or isn't committed.
   * A removed line leaves no trace in `lines`, so this is how a removal is known to be uncommitted.
   */
  dirty: boolean;
}

/** `git blame --porcelain` output → per line: the commit that last changed it, and its text. */
export function parseBlame(out: string): Pick<GitInfo, 'lines' | 'commits'> & { text: string[] } {
  const lines: (string | null)[] = [];
  const text: string[] = [];
  const commits: Record<string, Commit> = {};
  let sha = '';
  let line = 0;
  for (const l of out.split('\n')) {
    const head = /^([0-9a-f]{40}) \d+ (\d+)/.exec(l);
    if (head) {
      [, sha] = head;
      line = Number(head[2]);
      if (!ZERO_SHA.test(sha)) commits[sha] ??= { sha, author: '', time: 0, summary: '' };
    } else if (l.startsWith('\t')) {
      lines[line - 1] = ZERO_SHA.test(sha) ? null : sha;
      text[line - 1] = l.slice(1);
    } else if (commits[sha]) {
      if (l.startsWith('author ')) commits[sha].author = l.slice(7);
      else if (l.startsWith('author-time ')) commits[sha].time = Number(l.slice(12));
      else if (l.startsWith('summary ')) commits[sha].summary = l.slice(8);
    }
  }
  return { lines, commits, text };
}

/** Lines without their ending, so a CRLF checkout of an LF file still matches. */
const splitLines = (text: string) => text.replace(/\r?\n$/, '').split(/\r?\n/);

/**
 * Per line of `now`: the commit of the same line in the committed file (`head`
 * with its `shas`), or null when it isn't there. A longest common subsequence
 * after the common start and end; a rewrite too big for that keeps its middle at
 * null ("not committed yet"), the careful side.
 */
export function matchLines(now: string[], head: string[], shas: (string | null)[]): (string | null)[] {
  const out: (string | null)[] = Array(now.length).fill(null);
  let a = 0;
  while (a < now.length && a < head.length && now[a] === head[a]) { out[a] = shas[a]; a++; }
  let b = 0;
  while (b < now.length - a && b < head.length - a && now[now.length - 1 - b] === head[head.length - 1 - b]) {
    out[now.length - 1 - b] = shas[head.length - 1 - b];
    b++;
  }
  const n = now.length - a - b;
  const m = head.length - a - b;
  if (n * m > MAX_MATCH_CELLS) return out;
  const t = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) t[i][j] = now[a + i] === head[a + j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (now[a + i] === head[a + j]) { out[a + i] = shas[a + j]; i++; j++; }
    else if (t[i + 1][j] >= t[i][j + 1]) i++;
    else j++;
  }
  return out;
}

async function gitInfo(dir: string, text: string): Promise<GitInfo | null> {
  const git = resolveBin('git', { bins: ['git', 'git.exe'], env: 'HUDDLE_GIT_BIN' });
  if ('error' in git) return null;
  const run = (args: string[]) => execTool(git.path, [...GIT_ARGS, ...args], GIT_TIMEOUT_MS, undefined, dir, GIT_ENV).catch(() => null);
  if ((await run(['rev-parse', '--is-inside-work-tree']))?.code !== 0) return null; // no git repo here
  const now = splitLines(text);
  const log = await run(['log', '-1', '--format=%H%x00%an%x00%at%x00%s', '--', PROJECT_FILE]);
  const [sha, author, time, summary] = log?.code === 0 ? log.stdout.trim().split('\0') : [];
  const last = sha ? { sha, author, time: Number(time), summary } : null;
  const blame = last ? await run(['blame', '--porcelain', '--no-textconv', 'HEAD', '--', PROJECT_FILE]) : null;
  // Not in HEAD (never committed, or deleted there): nothing of it is committed.
  if (!blame || blame.code !== 0) return { lines: Array(now.length).fill(null), commits: {}, last, dirty: true };
  const committed = parseBlame(blame.stdout);
  const head = committed.text.map((l) => l.replace(/\r$/, ''));
  const dirty = now.length !== head.length || now.some((l, i) => l !== head[i]);
  return { lines: matchLines(now, head, committed.lines), commits: committed.commits, last, dirty };
}

export async function projectFile(
  args: Record<string, unknown>,
  huddleHome: string = CONFIG_DIR,
): Promise<{ text: string | null; git?: GitInfo | null }> {
  // A bad folder is a bad request; a bad file in it (too large, not a regular file) is
  // `bad_file`, so the gateway can show it as an error in the file, not as "couldn't check".
  const dir = checkToolCwd(args.cwd, huddleHome);
  let text: string | null;
  try {
    text = readFolderFile(dir, PROJECT_FILE, MAX_PROJECT_FILE_BYTES, huddleHome);
  } catch (err) {
    if (err instanceof PipeError && err.code === 'bad_request') throw new PipeError('bad_file', err.message);
    throw err;
  }
  if (text === null) return { text };
  return { text, git: await gitInfo(dir, text) };
}
