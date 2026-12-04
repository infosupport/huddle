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
// Egress goes through the Huddle firewall (fbk-egress.ts, docs/host-pipe.md "fbk
// egress"): before the start Huddle sets `network.enforce: true` with the gateway
// as the only allowed address, and after it trusts the Huddle CA and points the
// sandbox at the gateway's proxy with a secret of its own.

import { hostPipe, HostPipe } from '../host-pipe';
import { normalizeHostPath, hostPathError, hostPathLeaf, huddleHomeMountError, resolvedHuddleHomeError } from '../host-path';
import { getSetting, setSetting, saveSandboxIdentity, sandboxByProxySecretHash, sandboxProxySecretHash, clearSandboxIdentity } from '../db';
import { getCaCertPem } from '../tls-ca';
import { inspectContainer } from '../docker';
import { hashProxySecret, newProxySecret, redactProxyUrls } from './sbx-egress';
import { FBK_PROBE_SCRIPT, FBK_PROVISION_SCRIPT, fbkProxyUrl, parseFbkNetwork, pickGatewayIp } from './fbk-egress';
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
const DAEMON_STARTING_RE = /failed to connect to the daemon|daemon exited unexpectedly/i;

type PipeCall = Pick<HostPipe, 'call'>;

/** What the provider keeps between runs (the DB in production). */
export interface FbkStore {
  enabled(): boolean;
  setEnabled(on: boolean): void;
  /** Sandbox name → the workspace it was created for, so the IDE opens the right folder. */
  workspaces(): Record<string, string>;
  setWorkspace(name: string, path: string | null): void;
  /** Stores the hash of a sandbox's proxy secret (its identity at the gateway). */
  saveIdentity(name: string, secretHash: string): void;
  /** Forgets it again (provisioning failed): reconcile then tries again. */
  forgetIdentity(name: string): void;
  byHash(secretHash: string): string | null;
  identified(name: string): boolean;
  /** Every gateway address Huddle ever pointed a sandbox at (never a rule of the user's own). */
  egressIps(): string[];
  addEgressIp(ip: string): void;
  /** The gateway address a sandbox was routed to, once its provisioning worked. */
  routedTo(name: string): string | null;
  setRoutedTo(name: string, ip: string | null): void;
}

/** Where the gateway is, and the CA sandboxes must trust: injected for tests. */
export interface FbkEgressEnv {
  gatewayIp(): Promise<string | null>;
  caPem(): string;
}

export const liveFbkEgressEnv: FbkEgressEnv = {
  async gatewayIp() {
    try {
      return pickGatewayIp(await inspectContainer('huddle'));
    } catch {
      return pickGatewayIp({});
    }
  },
  caPem: () => getCaCertPem(),
};

const ENABLED_KEY = 'fbk.enabled';
const WORKSPACES_KEY = 'fbk.workspaces';
const EGRESS_IPS_KEY = 'fbk.egress.ips';
const ROUTED_KEY = 'fbk.egress.routed';

function readJson<T>(key: string, fallback: T, ok: (v: unknown) => boolean): T {
  try {
    const v = JSON.parse(getSetting(key) ?? 'null');
    return ok(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}
const isMap = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);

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
  saveIdentity: (name, secretHash) => saveSandboxIdentity('fbk', name, secretHash, '{}'),
  forgetIdentity: (name) => clearSandboxIdentity('fbk', name),
  byHash: (secretHash) => sandboxByProxySecretHash('fbk', secretHash),
  identified: (name) => sandboxProxySecretHash('fbk', name) !== null,
  egressIps: () => readJson<string[]>(EGRESS_IPS_KEY, [], Array.isArray),
  addEgressIp(ip) {
    const all = readJson<string[]>(EGRESS_IPS_KEY, [], Array.isArray);
    if (!all.includes(ip)) setSetting(EGRESS_IPS_KEY, JSON.stringify([...all, ip]));
  },
  routedTo: (name) => readJson<Record<string, string>>(ROUTED_KEY, {}, isMap)[name] ?? null,
  setRoutedTo(name, ip) {
    const all = readJson<Record<string, string>>(ROUTED_KEY, {}, isMap);
    if (ip === null) delete all[name];
    else all[name] = ip;
    setSetting(ROUTED_KEY, JSON.stringify(all));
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
    private readonly env: FbkEgressEnv = liveFbkEgressEnv,
  ) {}

  private async run(args: string[], timeoutMs = DEFAULT_TIMEOUT_MS, cwd?: string): Promise<RunResult> {
    const once = () => this.pipe.call<RunResult>(
      'tool.run',
      { tool: 'fbk', args, timeoutMs, ...(cwd ? { cwd } : {}) },
      { timeoutMs: timeoutMs + PIPE_GRACE_MS },
    );
    const r = await once();
    // Every fbk command starts the daemon when it is not running; two commands at
    // a cold start race for it and the loser fails. The daemon is up by then.
    if (r.code !== 0 && DAEMON_STARTING_RE.test(r.stderr)) {
      await new Promise((res) => setTimeout(res, this.retryDelayMs));
      return once();
    }
    return r;
  }

  /** Wait before retrying a command that lost the daemon start race (tests: 0). */
  retryDelayMs = 2_000;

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
      features: { names: false, maxWorkspaces: 1, firewall: true, recreate: false } };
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
      const gatewayIp = await this.env.gatewayIp();
      if (!gatewayIp) {
        steps.push({ label: 'Find the Huddle gateway', command: '', code: 1, stdout: '',
          stderr: "the gateway's container address is unknown, so the sandbox's traffic cannot be routed through Huddle" });
        return false;
      }
      if (!(await this.lockToGateway(workspace, gatewayIp, steps))) return false;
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
      return this.provision(name, workspace, gatewayIp, steps);
    });
    return { name, ok, steps };
  }

  private async step(steps: SandboxStep[], label: string, args: string[], cwd: string, timeoutMs = DEFAULT_TIMEOUT_MS, shown?: string[]): Promise<RunResult> {
    const r = await this.run(args, timeoutMs, cwd);
    steps.push({ label, command: displayCommand(shown ?? args, cwd), code: r.code,
      stdout: redactProxyUrls(r.stdout), stderr: redactProxyUrls(r.stderr) });
    return r;
  }

  /**
   * `.firebrick.yml` such that the sandbox can only reach the gateway: enforce on,
   * the gateway the one allowed address. Allow rules of the user's own are
   * refused, not removed: Huddle's firewall rules replace them, and the file is
   * theirs. A gateway address from an earlier run is moved to deny.
   */
  private async lockToGateway(workspace: string, gatewayIp: string, steps: SandboxStep[]): Promise<boolean> {
    let spec = await this.readSpec(workspace);
    if (spec === null) {
      if ((await this.step(steps, 'Create .firebrick.yml', ['init'], workspace)).code !== 0) return false;
      spec = await this.readSpec(workspace);
    }
    const net = spec === null ? null : parseFbkNetwork(spec);
    if (!net) {
      steps.push({ label: 'Read .firebrick.yml', command: '', code: 1, stdout: '',
        stderr: "Huddle cannot read the network section of .firebrick.yml; write it as 'network:' with enforce/allow/deny keys" });
      return false;
    }
    // Addresses Huddle itself pointed sandboxes at before are its own, not the user's.
    this.store.addEgressIp(gatewayIp);
    const ours = new Set(this.store.egressIps());
    const own = net.allow.filter((a) => !ours.has(a));
    if (own.length) {
      steps.push({ label: 'Check network rules', command: '', code: 1, stdout: '',
        stderr: `.firebrick.yml allows ${own.join(', ')}; with Huddle as the firewall the sandbox may only reach the gateway. ` +
          'Remove these network.allow rules and allow the hosts in Huddle instead.' });
      return false;
    }
    if (!net.enabled) {
      steps.push({ label: 'Check network rules', command: '', code: 1, stdout: '',
        stderr: '.firebrick.yml switches the network off (network.enabled: false), so the sandbox cannot reach Huddle either' });
      return false;
    }
    for (const old of net.allow.filter((a) => a !== gatewayIp && ours.has(a))) {
      if ((await this.step(steps, 'Drop an old gateway address', ['network', 'deny', '--yes', old], workspace, CREATE_TIMEOUT_MS)).code !== 0) return false;
    }
    if (!net.allow.includes(gatewayIp)) {
      if ((await this.step(steps, 'Allow only the Huddle gateway', ['network', 'allow', '--yes', gatewayIp], workspace, CREATE_TIMEOUT_MS)).code !== 0) return false;
    }
    if (!net.enforce) {
      if ((await this.step(steps, 'Enforce the network rules', ['network', 'policy', 'enable'], workspace, CREATE_TIMEOUT_MS)).code !== 0) return false;
    }
    return true;
  }

  private async readSpec(workspace: string): Promise<string | null> {
    try {
      const r = await this.pipe.call<{ text: string | null }>('fbk.spec', { cwd: workspace }, { timeoutMs: 10_000 });
      return typeof r?.text === 'string' ? r.text : null;
    } catch (err: any) {
      if (err?.code === 'unknown_op') throw new ToolFailedError('the host agent cannot read .firebrick.yml yet: update the Huddle CLI', 1);
      throw err;
    }
  }

  /**
   * In the sandbox, as root: trust the Huddle CA and use the gateway as proxy,
   * with a new secret (its identity at the gateway). Then check the route.
   */
  private async provision(name: string, workspace: string, gatewayIp: string, steps: SandboxStep[]): Promise<boolean> {
    const secret = newProxySecret();
    const url = fbkProxyUrl(name, secret, gatewayIp);
    this.store.saveIdentity(name, hashProxySecret(secret));
    const shownUrl = fbkProxyUrl(name, '***', gatewayIp);
    const prov = await this.step(steps, 'Route traffic through Huddle',
      ['run', 'sudo', 'sh', '-c', FBK_PROVISION_SCRIPT, 'huddle', url, this.env.caPem()], workspace, 120_000,
      ['run', 'sudo', 'sh', '-c', '<huddle proxy + CA setup>', 'huddle', shownUrl, '<huddle CA>']);
    if (prov.code !== 0) { this.forgetRoute(name); return false; }
    const probe = await this.step(steps, 'Check the route', ['run', 'sh', '-c', FBK_PROBE_SCRIPT, 'probe', url], workspace, 60_000,
      ['run', 'sh', '-c', FBK_PROBE_SCRIPT, 'probe', shownUrl]);
    const code = probe.stdout.trim();
    if (probe.code !== 0 || !/^\d{3}$/.test(code) || code === '000' || code === '407') {
      const last = steps[steps.length - 1];
      last.code = last.code || 1;
      last.stderr = `the sandbox did not reach the Huddle proxy at ${gatewayIp} (HTTP ${code || 'none'})`;
      this.forgetRoute(name);
      return false;
    }
    this.store.setRoutedTo(name, gatewayIp);
    return true;
  }

  private forgetRoute(name: string): void {
    this.store.forgetIdentity(name);
    this.store.setRoutedTo(name, null);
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

  /**
   * A sandbox Huddle made that is not routed through the current gateway address
   * (the container got another IP, its provisioning failed, or it is older than
   * Huddle's routing) is locked to it and provisioned again. True when nothing is
   * left to do; false to try again later. Stops as soon as Firebrick is switched off.
   */
  async reconcile(): Promise<boolean> {
    if (!this.isEnabled()) return true;
    const ip = await this.env.gatewayIp();
    if (!ip) return false;
    let listed: FbkListed[];
    try {
      // In the queue, like every command that changes something: not alongside a create.
      listed = await this.exclusive(() => this.listAll());
    } catch (err: any) {
      // Firebrick not installed (or a host agent without it): nothing to repair here.
      if (err?.code === 'tool_missing' || err?.code === 'not_allowed') return true;
      console.error('[fbk] reconcile: cannot list sandboxes:', err?.message ?? err);
      return false;
    }
    const workspaces = this.store.workspaces();
    let allDone = true;
    for (const s of listed) {
      const ws = workspaces[s.name];
      if (!ws || (this.store.routedTo(s.name) === ip && this.store.identified(s.name))) continue;
      const ok = await this.exclusive(async () => {
        if (!this.isEnabled()) return true; // switched off meanwhile: leave it alone
        const steps: SandboxStep[] = [];
        try {
          const done = (await this.lockToGateway(ws, ip, steps)) && this.isEnabled() && (await this.provision(s.name, ws, ip, steps));
          if (!done && this.isEnabled()) console.error(`[fbk] could not route ${s.name} through Huddle:`, steps.filter((x) => x.code !== 0).map((x) => `${x.label}: ${x.stderr}`).join('; '));
          return done || !this.isEnabled();
        } catch (err: any) {
          console.error(`[fbk] could not route ${s.name} through Huddle:`, err?.message ?? err);
          return false;
        }
      });
      if (!ok) allDone = false;
    }
    return allDone;
  }

  private reconcileTimer: NodeJS.Timeout | null = null;
  private reconcileRunning = false;
  private reconcileAgain = false;

  /**
   * Runs reconcile until it is done, every 30 s, while Firebrick is on. Started
   * at gateway start and when Firebrick is switched on; one loop at a time.
   */
  startReconcileLoop(retryMs = 30_000): void {
    // A request while a run is busy (Firebrick switched off and on during it) is
    // kept: that run may have skipped sandboxes because Firebrick was off.
    if (this.reconcileRunning) { this.reconcileAgain = true; return; }
    if (this.reconcileTimer) { clearTimeout(this.reconcileTimer); this.reconcileTimer = null; }
    this.reconcileRunning = true;
    this.reconcile()
      .catch((err) => { console.error('[fbk] reconcile failed:', err?.message ?? err); return false; })
      .then((done) => {
        this.reconcileRunning = false;
        if (this.reconcileAgain && this.isEnabled()) { this.reconcileAgain = false; this.startReconcileLoop(retryMs); return; }
        this.reconcileAgain = false;
        if (!done && this.isEnabled()) {
          this.reconcileTimer = setTimeout(() => { this.reconcileTimer = null; this.startReconcileLoop(retryMs); }, retryMs);
          this.reconcileTimer.unref?.();
        }
      });
  }

  // Off means Huddle leaves Firebrick alone (no list, no create, no remove). Its
  // sandboxes stay locked to the gateway, which then answers them with 407: switch
  // Huddle on again, or edit network in .firebrick.yml yourself.
  async setEnabled(enabled: boolean): Promise<SandboxStep[]> {
    // In the queue: a sandbox being repaired is finished first, and no later one
    // is started once Firebrick is off.
    await this.exclusive(async () => this.store.setEnabled(enabled));
    // Back on: sandboxes may point at an address the gateway no longer has.
    if (enabled) this.startReconcileLoop();
    else if (this.reconcileTimer) { clearTimeout(this.reconcileTimer); this.reconcileTimer = null; }
    return [];
  }

  // Nothing to recreate: a sandbox keeps its route through Huddle (reconcile
  // follows a new gateway address). Reported as done with no results.
  async recreateAll(reason: string): Promise<RecreateState> {
    const now = new Date().toISOString();
    return { running: false, reason, startedAt: now, finishedAt: now, results: [] };
  }
}
