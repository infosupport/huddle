// Firebrick (`fbk`, https://firebrick-sandbox.dev) as an environment provider:
// coding agents in a microVM per project folder, next to Docker Sandboxes.
//
// Firebrick works per folder: `fbk start` in a project folder creates (or starts)
// that folder's sandbox, named after the folder's `.firebrick.yml` or a hash of
// the path. So create runs `fbk start --yes` with the workspace as the host
// agent's working directory, and every other command names the sandbox. As with
// sbx, every command is an argv array for the host agent's `tool.run` (never a
// shell) and every value in it is validated here first.
//
// Egress: Firebrick enforces its own network policy inside the VM (allow/deny
// rules in `.firebrick.yml`, HTTPS checked by host name). Huddle does not route a
// Firebrick sandbox through its own firewall yet; see docs/host-pipe.md.

import { hostPipe, HostPipe } from '../host-pipe';
import { normalizeHostPath, hostPathError, hostPathLeaf, huddleHomeMountError, resolvedHuddleHomeError } from '../host-path';
import { getSetting, setSetting } from '../db';
import {
  EnvironmentProvider,
  IdeKind,
  IdeLink,
  InvalidSpecError,
  ProviderDisabledError,
  ProviderStatus,
  RecreateState,
  SandboxCreateResult,
  SandboxInfo,
  SandboxSpec,
  SandboxStep,
  ToolFailedError,
} from './types';
import { buildIdeLink, type RunResult } from './sbx';

// Firebrick runs any terminal agent with `fbk run <agent>`; the sandbox itself is
// agent-neutral, so the portal offers one choice.
export const FBK_AGENTS = ['shell'];
// The microsandbox name rule Firebrick checks (docs: configuration, `name`).
export const FBK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CREATE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const PIPE_GRACE_MS = 10_000;

type PipeCall = Pick<HostPipe, 'call'>;

/** What the provider keeps between runs (the DB in production). */
export interface FbkStore {
  enabled(): boolean;
  setEnabled(on: boolean): void;
  /** Sandbox name → the workspace it was created for, so the IDE opens the right folder. */
  workspaces(): Record<string, string>;
  setWorkspace(name: string, path: string | null): void;
}

const ENABLED_KEY = 'fbk.enabled';
const WORKSPACES_KEY = 'fbk.workspaces';

function readWorkspaces(): Record<string, string> {
  try {
    const v = JSON.parse(getSetting(WORKSPACES_KEY) ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export const dbFbkStore: FbkStore = {
  enabled: () => getSetting(ENABLED_KEY) === '1',
  setEnabled: (on) => setSetting(ENABLED_KEY, on ? '1' : '0'),
  workspaces: () => readWorkspaces(),
  setWorkspace(name, path) {
    const all = readWorkspaces();
    if (path === null) delete all[name];
    else all[name] = path;
    setSetting(WORKSPACES_KEY, JSON.stringify(all));
  },
};

/** The one workspace Firebrick gets: normalized and held to the mount rules. */
export function fbkWorkspace(spec: SandboxSpec): string {
  if (!Array.isArray(spec?.workspaces) || spec.workspaces.length === 0) throw new InvalidSpecError('a project folder is required');
  // Firebrick mounts one project folder; more need `mounts` in .firebrick.yml,
  // which is the user's file to write.
  if (spec.workspaces.length > 1) throw new InvalidSpecError('Firebrick takes one project folder; add more with mounts in its .firebrick.yml');
  const raw = spec.workspaces[0]?.path;
  if (typeof raw !== 'string') throw new InvalidSpecError('workspace path must be a string');
  const p = normalizeHostPath(raw);
  const problem = hostPathError(p);
  if (problem) throw new InvalidSpecError(`workspace path ${problem}`);
  const homeProblem = huddleHomeMountError(p, false);
  if (homeProblem) throw new InvalidSpecError(`workspace path ${homeProblem}`);
  if (spec.name !== undefined && spec.name !== '') {
    throw new InvalidSpecError("Firebrick names the sandbox itself (from the folder's .firebrick.yml or its path)");
  }
  return p;
}

interface FbkListed extends SandboxInfo {
  hostname?: string;
}

/** `fbk ls --format json`: [{ name, status, hostname }]. Never throws; null when it is not that shape. */
export function parseFbkLsJson(stdout: string): FbkListed[] | null {
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(data)) return null;
  const out: FbkListed[] = [];
  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (typeof r.name !== 'string' || !FBK_NAME_RE.test(r.name)) continue;
    out.push({
      name: r.name,
      provider: 'fbk',
      ...(typeof r.status === 'string' ? { status: r.status } : {}),
      ...(typeof r.hostname === 'string' && /^[A-Za-z0-9._-]+$/.test(r.hostname) ? { hostname: r.hostname } : {}),
    });
  }
  return out;
}

// `Connect with: ssh <host>` in the output of `fbk start`.
export function parseConnectHost(stdout: string): string | undefined {
  const m = /Connect with:\s*ssh\s+([A-Za-z0-9._-]+)/.exec(stdout);
  return m?.[1];
}

function displayCommand(args: string[], cwd?: string): string {
  const line = ['fbk', ...args].map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : JSON.stringify(a))).join(' ');
  return cwd ? `(in ${cwd}) ${line}` : line;
}

function failure(r: RunResult, what: string): ToolFailedError {
  const detail = (r.stderr || r.stdout).trim().slice(0, 2000);
  return new ToolFailedError(`${what} (exit ${r.code})${detail ? `: ${detail}` : ''}`, r.code);
}

export class FbkProvider implements EnvironmentProvider {
  readonly id = 'fbk';
  readonly label = 'Firebrick';
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly pipe: PipeCall = hostPipe,
    private readonly store: FbkStore = dbFbkStore,
  ) {}

  private run(args: string[], timeoutMs = DEFAULT_TIMEOUT_MS, cwd?: string): Promise<RunResult> {
    return this.pipe.call<RunResult>(
      'tool.run',
      { tool: 'fbk', args, timeoutMs, ...(cwd ? { cwd } : {}) },
      { timeoutMs: timeoutMs + PIPE_GRACE_MS },
    );
  }

  // One Firebrick command at a time from Huddle, so a remove cannot land in the middle of a create.
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  isEnabled(): boolean {
    return this.store.enabled();
  }

  private requireEnabled(): void {
    if (!this.isEnabled()) throw new ProviderDisabledError('Firebrick is switched off in Huddle');
  }

  async status(): Promise<ProviderStatus> {
    const base: ProviderStatus = { id: this.id, label: this.label, enabled: this.isEnabled(), available: false, agents: [...FBK_AGENTS],
      features: { names: false, maxWorkspaces: 1, firewall: false, recreate: false } };
    try {
      const r = await this.run(['--version']);
      if (r.code !== 0) return { ...base, error: failure(r, 'fbk --version failed').message };
      const version = r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 200);
      return { ...base, available: true, version };
    } catch (err: any) {
      if (err?.code === 'host_pipe_offline') throw err;
      if (err?.code === 'tool_missing') return { ...base, error: 'fbk is not installed on the host' };
      if (err?.code === 'not_allowed') return { ...base, error: 'the host agent does not know fbk yet: update the Huddle CLI' };
      return { ...base, error: err?.message ?? String(err) };
    }
  }

  private async listAll(): Promise<FbkListed[]> {
    const r = await this.run(['ls', '--format', 'json']);
    if (r.code !== 0) throw failure(r, 'fbk ls failed');
    const parsed = parseFbkLsJson(r.stdout);
    if (!parsed) throw new ToolFailedError('fbk ls did not return JSON (Firebrick too old?)', 1);
    const workspaces = this.store.workspaces();
    return parsed.map((s) => {
      const ws = Object.prototype.hasOwnProperty.call(workspaces, s.name) ? workspaces[s.name] : undefined;
      return ws ? { ...s, workspaces: [ws] } : s;
    });
  }

  async list(): Promise<SandboxInfo[]> {
    this.requireEnabled();
    return (await this.listAll()).map(({ hostname: _h, ...info }) => info);
  }

  async create(spec: SandboxSpec): Promise<SandboxCreateResult> {
    this.requireEnabled();
    const workspace = fbkWorkspace(spec);
    const steps: SandboxStep[] = [];
    let name = '';
    const ok = await this.exclusive(async () => {
      if (!this.isEnabled()) throw new ProviderDisabledError('Firebrick was switched off in Huddle');
      // fbkWorkspace checked the folder by name; a link into ~/.huddle passes that.
      // fbk runs on the host, so its agent is there to resolve it: no answer, no create.
      const linkProblem = await resolvedHuddleHomeError([{ path: workspace, readOnly: false }], this.pipe, undefined, true);
      if (linkProblem) {
        steps.push({ label: 'Check the folder', command: '', code: 1, stdout: '', stderr: `workspace path ${linkProblem}` });
        return false;
      }
      const before = new Set((await this.listAll()).map((s) => s.name));
      // --yes: the user asked for this sandbox in the portal; Firebrick would
      // otherwise wait on a terminal prompt to approve the folder's settings.
      const args = ['start', '--yes'];
      const r = await this.run(args, CREATE_TIMEOUT_MS, workspace);
      steps.push({ label: 'Start sandbox', command: displayCommand(args, workspace), code: r.code, stdout: r.stdout, stderr: r.stderr });
      if (r.code !== 0) return false;
      // The sandbox for this folder: the new one, else the one whose host `fbk start` printed.
      const after = await this.listAll();
      const host = parseConnectHost(r.stdout);
      const made = after.find((s) => !before.has(s.name)) ?? after.find((s) => host && s.hostname === host);
      if (!made) {
        steps.push({ label: 'Find sandbox', command: displayCommand(['ls', '--format', 'json']), code: 1, stdout: '', stderr: 'fbk start succeeded, but no sandbox for this folder shows in fbk ls' });
        return false;
      }
      name = made.name;
      this.store.setWorkspace(name, workspace);
      return true;
    });
    return { name, ok, steps };
  }

  async remove(name: string, opts: { force: boolean }): Promise<void> {
    this.requireEnabled();
    if (!FBK_NAME_RE.test(name)) throw new InvalidSpecError('invalid sandbox name');
    await this.exclusive(async () => {
      if (!this.isEnabled()) throw new ProviderDisabledError('Firebrick was switched off in Huddle');
      const r = await this.run(opts.force ? ['rm', '--force', name] : ['rm', name]);
      if (r.code !== 0) throw failure(r, 'fbk rm failed');
      this.store.setWorkspace(name, null);
    });
  }

  // Firebrick writes an ssh config entry per sandbox (`<name>.fbk`, see its
  // editor support docs); the IDE on the host connects to that host name.
  async ideLink(name: string, ide: IdeKind): Promise<IdeLink> {
    this.requireEnabled();
    if (!FBK_NAME_RE.test(name)) throw new InvalidSpecError('invalid sandbox name');
    const info = (await this.listAll()).find((s) => s.name === name);
    if (!info) throw new InvalidSpecError(`no sandbox named ${name}`);
    if (!info.hostname) throw new ToolFailedError('fbk ls gave no ssh host name for this sandbox', 1);
    const ws = this.store.workspaces()[name] ?? null;
    // Firebrick mounts the project folder at /workspaces/<leaf>.
    const folder = ws ? `/workspaces/${hostPathLeaf(ws)}` : undefined;
    return { link: buildIdeLink(ide, info.hostname, folder), sshHost: info.hostname };
  }

  // Nothing to reconfigure on the host: Firebrick keeps its own network policy.
  // Off means Huddle leaves Firebrick alone (no list, no create, no remove).
  async setEnabled(enabled: boolean): Promise<SandboxStep[]> {
    this.store.setEnabled(enabled);
    return [];
  }

  // Firebrick needs no recreate to follow Huddle (its egress is its own); `fbk
  // upgrade` per sandbox is the user's call. Reported as done with no results.
  async recreateAll(reason: string): Promise<RecreateState> {
    const now = new Date().toISOString();
    return { running: false, reason, startedAt: now, finishedAt: now, results: [] };
  }
}
