import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  FbkProvider,
  FbkStore,
  fbkWorkspace,
  parseFbkLsJson,
  parseConnectHost,
} from '../src/environments/fbk';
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

function memStore(enabled = true): FbkStore & { ws: Record<string, string> } {
  const ws: Record<string, string> = {};
  let on = enabled;
  return {
    ws,
    enabled: () => on,
    setEnabled: (v) => { on = v; },
    workspaces: () => ({ ...ws }),
    setWorkspace: (n, p) => { if (p === null) delete ws[n]; else ws[n] = p; },
  };
}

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
      features: { names: false, maxWorkspaces: 1, firewall: false, recreate: false } });

    const missing = new FbkProvider(fakePipe([new HostPipeError('tool_missing', 'nope')]) as any, memStore());
    expect(await missing.status()).toMatchObject({ available: false, error: 'fbk is not installed on the host' });

    const old = new FbkProvider(fakePipe([new HostPipeError('not_allowed', 'nope')]) as any, memStore());
    expect((await old.status()).error).toMatch(/update the Huddle CLI/);

    const offline = new FbkProvider(fakePipe([new HostPipeError('host_pipe_offline', 'down')]) as any, memStore());
    await expect(offline.status()).rejects.toMatchObject({ code: 'host_pipe_offline' });
  });

  it('create runs `fbk start --yes` in the project folder and returns the new sandbox', async () => {
    const pipe = fakePipe([LS_EMPTY, { code: 0, stdout: 'Connect with: ssh my-app.fbk\n' }, LS_ONE]);
    const store = memStore();
    const p = new FbkProvider(pipe as any, store);
    const r = await p.create({ agent: 'shell', workspaces: [{ path: '/home/me/my-app', readOnly: false }] });
    expect(r).toMatchObject({ name: 'my-app', ok: true });
    expect(pipe.calls[1].args).toEqual({ tool: 'fbk', args: ['start', '--yes'], timeoutMs: 15 * 60_000, cwd: '/home/me/my-app' });
    expect(store.ws['my-app']).toBe('/home/me/my-app');
    expect(r.steps[0].command).toBe('(in /home/me/my-app) fbk start --yes');
  });

  it('create reports a failing fbk start as a failed step', async () => {
    const pipe = fakePipe([LS_EMPTY, { code: 1, stderr: 'mounts not approved' }]);
    const r = await new FbkProvider(pipe as any, memStore()).create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] });
    expect(r.ok).toBe(false);
    expect(r.steps[0]).toMatchObject({ code: 1, stderr: 'mounts not approved' });
  });

  describe('a project folder that is a link into ~/.huddle', () => {
    let before: string | undefined;
    beforeEach(() => { before = process.env.HUDDLE_HOST_HOME_DIR; process.env.HUDDLE_HOST_HOME_DIR = '/home/me/.huddle'; });
    afterEach(() => { if (before === undefined) delete process.env.HUDDLE_HOST_HOME_DIR; else process.env.HUDDLE_HOST_HOME_DIR = before; });

    it('is refused before fbk start runs', async () => {
      const pipe = fakePipe([{ paths: ['/home/me/.huddle', '/home/me/.huddle/pipe'] } as any]);
      const r = await new FbkProvider(pipe as any, memStore()).create({ agent: 'shell', workspaces: [{ path: '/home/me/sneaky', readOnly: false }] });
      expect(r.ok).toBe(false);
      expect(r.steps[0]).toMatchObject({ label: 'Check the folder', code: 1 });
      expect(r.steps[0].stderr).toMatch(/leads to \/home\/me\/\.huddle\/pipe/);
      expect(pipe.calls.map((c) => c.op)).toEqual(['fs.resolve']);
    });

    it('is not created when the host agent cannot resolve it', async () => {
      const pipe = fakePipe([new HostPipeError('unknown_op', 'old agent')]);
      await expect(new FbkProvider(pipe as any, memStore()).create({ agent: 'shell', workspaces: [{ path: '/home/me/app', readOnly: false }] }))
        .rejects.toMatchObject({ code: 'unknown_op' });
      expect(pipe.calls.some((c) => c.args?.args?.[0] === 'start')).toBe(false);
    });
  });

  it('refuses everything while switched off', async () => {
    const p = new FbkProvider(fakePipe([]) as any, memStore(false));
    await expect(p.list()).rejects.toThrow(ProviderDisabledError);
    await expect(p.create({ agent: 'shell', workspaces: [{ path: '/w', readOnly: false }] })).rejects.toThrow(ProviderDisabledError);
    await expect(p.remove('my-app', { force: false })).rejects.toThrow(ProviderDisabledError);
  });

  it('remove passes --force only when asked and validates the name', async () => {
    const pipe = fakePipe([{ code: 0 }, { code: 0 }]);
    const store = memStore();
    store.ws['my-app'] = '/w';
    const p = new FbkProvider(pipe as any, store);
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
    const p = new FbkProvider(fakePipe([]) as any, store);
    expect(await p.setEnabled(true)).toEqual([]);
    expect(p.isEnabled()).toBe(true);
    await p.setEnabled(false);
    expect(p.isEnabled()).toBe(false);
  });
});
