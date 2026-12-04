import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  FbkProvider,
  FbkStore,
  fbkWorkspace,
  parseFbkLsJson,
  parseConnectHost,
  FbkEgressEnv,
} from '../src/environments/fbk';
import { parseFbkNetwork, fbkEgressIdentify, pickGatewayIp, fbkProxyUrl } from '../src/environments/fbk-egress';
import { hashProxySecret } from '../src/environments/sbx-egress';
import { InvalidSpecError, ProviderDisabledError, ToolFailedError } from '../src/environments/types';
import { HostPipeError } from '../src/host-pipe';

// The Firebrick provider only talks through hostPipe.call('tool.run', ...): the
// stub records the argv (and cwd) sent to the host and plays fbk output back.

type Reply = { code: number; stdout?: string; stderr?: string } | Error;

function fakePipe(replies: Reply[]) {
  const calls: { op: string; args: any; opts: any }[] = [];
  return {
    calls,
    call: async (op: string, args: any, opts: any) => {
      calls.push({ op, args, opts });
      const r = replies.shift();
      if (!r) throw new Error(`unexpected call: ${JSON.stringify(args)}`);
      if (r instanceof Error) throw r;
      return { stdout: '', stderr: '', ...r } as any;
    },
  };
}

function memStore(enabled = true) {
  const ws: Record<string, string> = {};
  const ids: Record<string, string> = {};
  let on = enabled;
  const ips: string[] = [];
  const routed: Record<string, string> = {};
  const store: FbkStore & { ws: Record<string, string>; ids: Record<string, string>; ips: string[]; routed: Record<string, string> } = {
    ws,
    ids,
    ips,
    routed,
    enabled: () => on,
    setEnabled: (v) => { on = v; },
    workspaces: () => ({ ...ws }),
    setWorkspace: (n, p) => { if (p === null) delete ws[n]; else ws[n] = p; },
    saveIdentity: (n, h) => { ids[n] = h; },
    forgetIdentity: (n) => { delete ids[n]; },
    byHash: (h) => Object.keys(ids).find((n) => ids[n] === h) ?? null,
    identified: (n) => n in ids,
    egressIps: () => [...ips],
    addEgressIp: (v) => { if (!ips.includes(v)) ips.push(v); },
    routedTo: (n) => routed[n] ?? null,
    setRoutedTo: (n, v) => { if (v === null) delete routed[n]; else routed[n] = v; },
  };
  return store;
}

const GW = '172.20.0.2';
const ENV: FbkEgressEnv = { gatewayIp: async () => GW, caPem: () => '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----' };
const prov = (pipe: any, store = memStore(), env: FbkEgressEnv = ENV) => new FbkProvider(pipe, store, env);

const LS_EMPTY = { code: 0, stdout: '[]' };
const LS_ONE = { code: 0, stdout: JSON.stringify([{ name: 'my-app', status: 'running', hostname: 'my-app.fbk' }]) };

describe('parseFbkLsJson', () => {
  it('reads name, status and host name', () => {
    expect(parseFbkLsJson('[{"name":"firebrick-d9f287","status":"running","hostname":"my-project.fbk"}]')).toEqual([
      { name: 'firebrick-d9f287', provider: 'fbk', status: 'running', hostname: 'my-project.fbk' },
    ]);
  });

  it('drops rows with an invalid name or host name, and refuses non-JSON', () => {
    expect(parseFbkLsJson('[{"name":"../x"},{"name":"ok","hostname":"a b"}]')).toEqual([{ name: 'ok', provider: 'fbk' }]);
    expect(parseFbkLsJson('NAME STATUS')).toBeNull();
    expect(parseFbkLsJson('{"name":"x"}')).toBeNull();
  });
});

describe('parseConnectHost', () => {
  it('finds the ssh host fbk start prints', () => {
    expect(parseConnectHost('Created sandbox\nConnect with: ssh myproject.fbk\nOpen in VS Code: ...')).toBe('myproject.fbk');
    expect(parseConnectHost('nothing here')).toBeUndefined();
  });
});

describe('fbkWorkspace', () => {
  it('takes exactly one absolute folder', () => {
    expect(fbkWorkspace({ agent: 'shell', workspaces: [{ path: '/home/me/app/', readOnly: false }] })).toBe('/home/me/app');
    expect(() => fbkWorkspace({ agent: 'shell', workspaces: [] })).toThrow(InvalidSpecError);
    expect(() => fbkWorkspace({ agent: 'shell', workspaces: [{ path: '/a', readOnly: false }, { path: '/b', readOnly: true }] }))
      .toThrow(/one project folder/);
    expect(() => fbkWorkspace({ agent: 'shell', workspaces: [{ path: 'relative', readOnly: false }] })).toThrow(InvalidSpecError);
  });

  it('refuses a name: Firebrick names the sandbox itself', () => {
    expect(() => fbkWorkspace({ name: 'x', agent: 'shell', workspaces: [{ path: '/a', readOnly: false }] })).toThrow(/names the sandbox itself/);
  });
});

describe('FbkProvider', () => {
  it('status: available with the version, or the reason it is not', async () => {
    const ok = new FbkProvider(fakePipe([{ code: 0, stdout: 'fbk 0.9.0\n' }]) as any, memStore());
    expect(await ok.status()).toMatchObject({ id: 'fbk', label: 'Firebrick', available: true, version: 'fbk 0.9.0', agents: ['shell'],
      features: { names: false, maxWorkspaces: 1, firewall: true, recreate: false } });

    const missing = new FbkProvider(fakePipe([new HostPipeError('tool_missing', 'nope')]) as any, memStore());
    expect(await missing.status()).toMatchObject({ available: false, error: 'fbk is not installed on the host' });

    const old = new FbkProvider(fakePipe([new HostPipeError('not_allowed', 'nope')]) as any, memStore());
    expect((await old.status()).error).toMatch(/update the Huddle CLI/);

    const offline = new FbkProvider(fakePipe([new HostPipeError('host_pipe_offline', 'down')]) as any, memStore());
    await expect(offline.status()).rejects.toMatchObject({ code: 'host_pipe_offline' });
  });

  const LOCKED = { text: `name: my-app\nnetwork:\n  enforce: true\n  allow:\n  - ${GW}\n  deny: []\n` };
  const PROBE_OK = { code: 0, stdout: '403' };

  it('create locks .firebrick.yml to the gateway, starts in the folder and routes through Huddle', async () => {
    const pipe = fakePipe([
      { text: null } as any,                      // fbk.spec: no .firebrick.yml yet
      { code: 0, stdout: 'Created .firebrick.yml' }, // fbk init
      { text: 'name: my-app\ninit: true\n' } as any,  // fbk.spec: no network section
      { code: 0 },                                  // network allow
      { code: 0 },                                  // network policy enable
      LS_EMPTY,
      { code: 0, stdout: 'Connect with: ssh my-app.fbk\n' },
      LS_ONE,
      { code: 0 },                                  // provision
      PROBE_OK,
    ]);
    const store = memStore();
    const r = await prov(pipe as any, store).create({ agent: 'shell', workspaces: [{ path: '/home/me/my-app', readOnly: false }] });
    expect(r).toMatchObject({ name: 'my-app', ok: true });
    const runs = pipe.calls.filter((c) => c.op === 'tool.run').map((c) => c.args.args.slice(0, 4));
    expect(runs).toEqual([
      ['init'],
      ['network', 'allow', '--yes', GW],
      ['network', 'policy', 'enable'],
      ['ls', '--format', 'json'],
      ['start', '--yes'],
      ['ls', '--format', 'json'],
      ['run', 'sudo', 'sh', '-c'],
      ['run', 'sh', '-c', expect.any(String)],
    ]);
    expect(pipe.calls.filter((c) => c.op === 'tool.run' && c.args.args[0] !== 'ls').every((c) => c.args.cwd === '/home/me/my-app')).toBe(true);
    expect(store.ws['my-app']).toBe('/home/me/my-app');
    expect(store.ips).toEqual([GW]);
    expect(store.routed['my-app']).toBe(GW);
    // The secret reaches the sandbox, but its hash is what the gateway keeps, and no step shows it.
    const provArgs = pipe.calls.find((c) => c.args?.args?.[1] === 'sudo')!.args.args;
    const url = provArgs[6] as string;
    const secret = /^http:\/\/my-app:([^@]+)@172\.20\.0\.2:3129$/.exec(url)![1];
    expect(store.ids['my-app']).toBe(hashProxySecret(secret));
    expect(provArgs[7]).toContain('BEGIN CERTIFICATE');
    expect(JSON.stringify(r.steps)).not.toContain(secret);
    expect(r.steps.find((x) => x.label === 'Route traffic through Huddle')!.command).toContain('my-app:***@172.20.0.2:3129');
  });

  it('leaves a .firebrick.yml that is already locked to the gateway alone', async () => {
    const pipe = fakePipe([LOCKED as any, LS_EMPTY, { code: 0 }, LS_ONE, { code: 0 }, PROBE_OK]);
    const r = await prov(pipe as any).create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] });
    expect(r.ok).toBe(true);
    expect(pipe.calls.some((c) => c.args?.args?.[0] === 'network')).toBe(false);
  });

  it("refuses allow rules of the user's own: Huddle is the firewall", async () => {
    const pipe = fakePipe([{ text: 'network:\n  enforce: true\n  allow: [github.com, "*.npmjs.org"]\n' } as any]);
    const r = await prov(pipe as any).create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] });
    expect(r.ok).toBe(false);
    expect(r.steps[0]).toMatchObject({ label: 'Check network rules', code: 1 });
    expect(r.steps[0].stderr).toMatch(/allows github\.com, \*\.npmjs\.org/);
    expect(pipe.calls.some((c) => c.args?.args?.[0] === 'start')).toBe(false);
  });

  it('moves the address of an earlier gateway to deny', async () => {
    const store = memStore();
    store.addEgressIp('172.20.0.9');
    const pipe = fakePipe([{ text: 'network:\n  enforce: true\n  allow:\n  - 172.20.0.9\n' } as any, { code: 0 }, { code: 0 }, LS_EMPTY, { code: 0 }, LS_ONE, { code: 0 }, PROBE_OK]);
    const r = await prov(pipe as any, store).create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] });
    expect(r.ok).toBe(true);
    expect(pipe.calls.slice(1, 3).map((c) => c.args.args)).toEqual([['network', 'deny', '--yes', '172.20.0.9'], ['network', 'allow', '--yes', GW]]);
  });

  it('fails when the sandbox does not reach the Huddle proxy', async () => {
    const pipe = fakePipe([LOCKED as any, LS_EMPTY, { code: 0 }, LS_ONE, { code: 0 }, { code: 0, stdout: '407' }]);
    const r = await prov(pipe as any).create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] });
    expect(r.ok).toBe(false);
    expect(r.steps[r.steps.length - 1]).toMatchObject({ label: 'Check the route', code: 1 });
    expect(r.steps[r.steps.length - 1].stderr).toMatch(/did not reach the Huddle proxy at 172\.20\.0\.2 \(HTTP 407\)/);
  });

  it('forgets the identity when provisioning fails, so reconcile tries again', async () => {
    const store = memStore();
    const pipe = fakePipe([LOCKED as any, LS_EMPTY, { code: 0 }, LS_ONE, { code: 1, stderr: 'sudo: no' }]);
    const r = await prov(pipe as any, store).create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] });
    expect(r.ok).toBe(false);
    expect(store.identified('my-app')).toBe(false);
    expect(store.routed['my-app']).toBeUndefined();
    expect(store.ws['my-app']).toBe('/w');
  });

  it('reconcile moves every sandbox, not only the first, and keeps the old baseline until all are done', async () => {
    const store = memStore();
    store.setWorkspace('a', '/a'); store.saveIdentity('a', 'old-a'); store.setRoutedTo('a', '172.20.0.9');
    store.setWorkspace('b', '/b'); store.saveIdentity('b', 'old-b'); store.setRoutedTo('b', '172.20.0.9');
    store.addEgressIp('172.20.0.9');
    const OLD = { text: 'network:\n  enforce: true\n  allow:\n  - 172.20.0.9\n' } as any;
    const LS_AB = { code: 0, stdout: JSON.stringify([{ name: 'a', status: 'running' }, { name: 'b', status: 'running' }]) };
    const pipe = fakePipe([LS_AB, OLD, { code: 0 }, { code: 0 }, { code: 0 }, PROBE_OK, OLD, { code: 0 }, { code: 0 }, { code: 0 }, PROBE_OK]);
    expect(await prov(pipe as any, store).reconcile()).toBe(true);
    expect(store.ids.a).not.toBe('old-a');
    expect(store.ids.b).not.toBe('old-b');
    expect(store.routed).toEqual({ a: GW, b: GW });
  });

  it('reconcile reports not done (retry) when a sandbox cannot be moved', async () => {
    const store = memStore();
    store.setWorkspace('my-app', '/w'); store.saveIdentity('my-app', 'old'); store.setRoutedTo('my-app', '172.20.0.9');
    store.addEgressIp('172.20.0.9');
    const pipe = fakePipe([LS_ONE, { text: 'network:\n  enforce: true\n  allow:\n  - 172.20.0.9\n' } as any, { code: 1, stderr: 'busy' }]);
    expect(await prov(pipe as any, store).reconcile()).toBe(false);
    expect(store.routed['my-app']).toBe('172.20.0.9');
  });

  it('a create after two address changes still knows every Huddle address as its own', async () => {
    const store = memStore();
    store.addEgressIp('172.20.0.7'); store.addEgressIp('172.20.0.9');
    const pipe = fakePipe([{ text: 'network:\n  enforce: true\n  allow:\n  - 172.20.0.7\n  - 172.20.0.9\n' } as any,
      { code: 0 }, { code: 0 }, { code: 0 }, LS_EMPTY, { code: 0 }, LS_ONE, { code: 0 }, PROBE_OK]);
    const r = await prov(pipe as any, store).create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] });
    expect(r.ok).toBe(true);
    expect(pipe.calls.slice(1, 4).map((c) => c.args.args.slice(0, 2).concat(c.args.args[3]))).toEqual([
      ['network', 'deny', '172.20.0.7'], ['network', 'deny', '172.20.0.9'], ['network', 'allow', GW]]);
  });

  it('reconcile stops touching sandboxes once Firebrick is switched off', async () => {
    const store = memStore();
    store.setWorkspace('my-app', '/w');
    const pipe = fakePipe([LS_ONE]);
    const p = prov(pipe as any, store);
    const origList = (p as any).listAll.bind(p);
    (p as any).listAll = async () => { const r = await origList(); store.setEnabled(false); return r; };
    expect(await p.reconcile()).toBe(true);
    expect(pipe.calls.length).toBe(1);
    expect(store.identified('my-app')).toBe(false);
  });

  it('runs reconcile again when asked while a run was busy', async () => {
    const store = memStore();
    const p = prov(fakePipe([]) as any, store);
    let runs = 0;
    let release!: () => void;
    (p as any).reconcile = () => { runs++; return runs === 1 ? new Promise<boolean>((r) => { release = () => r(true); }) : Promise.resolve(true); };
    p.startReconcileLoop(10);
    p.startReconcileLoop(10); // e.g. switched off and on during the first run
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(2);
  });

  it('retries a command once when it lost the race to start the Firebrick daemon', async () => {
    const lost = { code: 1, stderr: 'Error: failed to connect to the daemon\n  1: the firebrick daemon exited unexpectedly (exit status: 1)' };
    const pipe = fakePipe([{ text: null } as any, lost, { code: 0 }, LOCKED as any, LS_EMPTY, { code: 0 }, LS_ONE, { code: 0 }, PROBE_OK]);
    const p = prov(pipe as any);
    p.retryDelayMs = 0;
    const r = await p.create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] });
    expect(r.ok).toBe(true);
    expect(pipe.calls.filter((c) => c.args?.args?.[0] === 'init').length).toBe(2);
  });

  it('refuses when the gateway address is unknown', async () => {
    const r = await prov(fakePipe([]) as any, memStore(), { gatewayIp: async () => null, caPem: () => '' })
      .create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] });
    expect(r.ok).toBe(false);
    expect(r.steps[0].label).toBe('Find the Huddle gateway');
  });

  it('create reports a failing fbk start as a failed step', async () => {
    const pipe = fakePipe([LOCKED as any, LS_EMPTY, { code: 1, stderr: 'mounts not approved' }]);
    const r = await prov(pipe as any, memStore()).create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] });
    expect(r.ok).toBe(false);
    expect(r.steps[0]).toMatchObject({ code: 1, stderr: 'mounts not approved' });
  });

  it('reconcile re-routes sandboxes after the gateway got another address', async () => {
    const store = memStore();
    store.setWorkspace('my-app', '/w');
    store.saveIdentity('my-app', 'old');
    store.addEgressIp('172.20.0.9'); store.setRoutedTo('my-app', '172.20.0.9');
    const pipe = fakePipe([LS_ONE, { text: 'network:\n  enforce: true\n  allow:\n  - 172.20.0.9\n' } as any, { code: 0 }, { code: 0 }, { code: 0 }, PROBE_OK]);
    expect(await prov(pipe as any, store).reconcile()).toBe(true);
    expect(store.routed['my-app']).toBe(GW);
    expect(store.ids['my-app']).not.toBe('old');
  });

  describe('a project folder that is a link into ~/.huddle', () => {
    let before: string | undefined;
    beforeEach(() => { before = process.env.HUDDLE_HOST_HOME_DIR; process.env.HUDDLE_HOST_HOME_DIR = '/home/me/.huddle'; });
    afterEach(() => { if (before === undefined) delete process.env.HUDDLE_HOST_HOME_DIR; else process.env.HUDDLE_HOST_HOME_DIR = before; });

    it('is refused before fbk start runs', async () => {
      const pipe = fakePipe([{ paths: ['/home/me/.huddle', '/home/me/.huddle/pipe'] } as any]);
      const r = await prov(pipe as any, memStore()).create({ agent: 'shell', workspaces: [{ path: '/home/me/sneaky', readOnly: false }] });
      expect(r.ok).toBe(false);
      expect(r.steps[0]).toMatchObject({ label: 'Check the folder', code: 1 });
      expect(r.steps[0].stderr).toMatch(/leads to \/home\/me\/\.huddle\/pipe/);
      expect(pipe.calls.map((c) => c.op)).toEqual(['fs.resolve']);
    });

    it('is not created when the host agent cannot resolve it', async () => {
      const pipe = fakePipe([new HostPipeError('unknown_op', 'old agent')]);
      await expect(prov(pipe as any, memStore()).create({ agent: 'shell', workspaces: [{ path: '/home/me/app', readOnly: false }] }))
        .rejects.toMatchObject({ code: 'unknown_op' });
      expect(pipe.calls.some((c) => c.args?.args?.[0] === 'start')).toBe(false);
    });
  });

  it('refuses everything while switched off', async () => {
    const p = prov(fakePipe([]) as any, memStore(false));
    await expect(p.list()).rejects.toThrow(ProviderDisabledError);
    await expect(p.create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] })).rejects.toThrow(ProviderDisabledError);
    await expect(p.remove('my-app', { force: false })).rejects.toThrow(ProviderDisabledError);
  });

  it('remove passes --force only when asked and validates the name', async () => {
    const pipe = fakePipe([{ code: 0 }, { code: 0 }]);
    const store = memStore();
    store.ws['my-app'] = '/w';
    const p = prov(pipe as any, store);
    await p.remove('my-app', { force: true });
    await p.remove('my-app', { force: false });
    expect(pipe.calls.map((c) => c.args.args)).toEqual([['rm', '--force', 'my-app'], ['rm', 'my-app']]);
    expect(store.ws['my-app']).toBeUndefined();
    await expect(p.remove('../x', { force: false })).rejects.toThrow(InvalidSpecError);
  });

  it('remove surfaces a failing fbk rm', async () => {
    const p = new FbkProvider(fakePipe([{ code: 1, stderr: 'sandbox is running' }]) as any, memStore());
    await expect(p.remove('my-app', { force: false })).rejects.toThrow(ToolFailedError);
  });

  it('ideLink uses the .fbk ssh host and the /workspaces/<leaf> folder', async () => {
    const store = memStore();
    store.ws['my-app'] = '/home/me/my-app';
    const p = new FbkProvider(fakePipe([LS_ONE, LS_ONE]) as any, store);
    expect(await p.ideLink('my-app', 'vscode')).toEqual({
      link: 'vscode://vscode-remote/ssh-remote+my-app.fbk/workspaces/my-app',
      sshHost: 'my-app.fbk',
    });
    const jb = await p.ideLink('my-app', 'jetbrains');
    expect(jb.link).toBe('jetbrains://gateway/ssh/environment?h=my-app.fbk&launchIde=true&projectHint=%2Fworkspaces%2Fmy-app');
  });

  it('switching on and off only flips the setting', async () => {
    const store = memStore(false);
    const p = prov(fakePipe([]) as any, store);
    expect(await p.setEnabled(true)).toEqual([]);
    expect(p.isEnabled()).toBe(true);
    await p.setEnabled(false);
    expect(p.isEnabled()).toBe(false);
  });
});

describe('parseFbkNetwork', () => {
  it('reads what fbk writes and flow lists', () => {
    expect(parseFbkNetwork('name: x\nnetwork:\n  enforce: true\n  allow:\n  - 172.20.0.2\n  deny: []\nports: []\n'))
      .toEqual({ enabled: true, enforce: true, allow: ['172.20.0.2'], deny: [] });
    expect(parseFbkNetwork('network:\n  enabled: false # offline\n  allow: ["a.com", \'*.b.org\']\n'))
      .toEqual({ enabled: false, enforce: false, allow: ['a.com', '*.b.org'], deny: [] });
    expect(parseFbkNetwork('name: x\n')).toEqual({ enabled: true, enforce: false, allow: [], deny: [] });
  });

  it('gives up on what it cannot read with certainty', () => {
    expect(parseFbkNetwork('network: { enforce: true }\n')).toBeNull();
    expect(parseFbkNetwork('network:\n  enforce: maybe\n')).toBeNull();
    expect(parseFbkNetwork('network:\n  allow: *anchor\n')).toBeNull();
    expect(parseFbkNetwork('network:\n  presets:\n  - node\n')).toBeNull();
  });
});

describe('fbk egress identity', () => {
  const hdr = (user: string, pass: string) => ({ headers: { 'proxy-authorization': 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64') } });
  const ids: Record<string, string> = { 'my-app': hashProxySecret('s3cret') };
  const store = (on = true) => ({ enabled: () => on, byHash: (h: string) => Object.keys(ids).find((n) => ids[n] === h) ?? null });

  it('names a sandbox by its secret', () => {
    expect(fbkEgressIdentify(store())(hdr('my-app', 's3cret'))).toBe('fbk:my-app');
  });
  it('treats a malformed user name as unknown instead of throwing', () => {
    expect(fbkEgressIdentify(store())(hdr('%E0%A4%A', 's3cret'))).toBeNull();
  });
  it('refuses a wrong secret, another name, no header, or Firebrick switched off', () => {
    expect(fbkEgressIdentify(store())(hdr('my-app', 'nope'))).toBeNull();
    expect(fbkEgressIdentify(store())(hdr('other', 's3cret'))).toBeNull();
    expect(fbkEgressIdentify(store())({ headers: {} })).toBeNull();
    expect(fbkEgressIdentify(store(false))(hdr('my-app', 's3cret'))).toBeNull();
  });
  it('builds the proxy URL the sandbox gets', () => {
    expect(fbkProxyUrl('my-app', 'abc', '172.20.0.2')).toBe('http://my-app:abc@172.20.0.2:3129');
  });
});

describe('pickGatewayIp', () => {
  const inspect = { NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.2' }, 'devcontainer-net': { IPAddress: '172.20.0.2' } } } };
  it('prefers devcontainer-net, then bridge, and takes an override', () => {
    expect(pickGatewayIp(inspect, {})).toBe('172.20.0.2');
    expect(pickGatewayIp({ NetworkSettings: { Networks: { bridge: { IPAddress: '172.17.0.2' } } } }, {})).toBe('172.17.0.2');
    expect(pickGatewayIp(inspect, { HUDDLE_FBK_EGRESS_HOST: '10.0.0.5' })).toBe('10.0.0.5');
    expect(pickGatewayIp(inspect, { HUDDLE_FBK_EGRESS_HOST: 'not-an-ip' })).toBeNull();
    expect(pickGatewayIp({}, {})).toBeNull();
  });
});
