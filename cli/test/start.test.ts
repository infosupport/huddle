import { describe, it, expect } from 'vitest';
import { cliWorkdir } from '../src/start';
import { shellCommand } from '../src/shell-command';
import { gatewayIsLocal } from '../src/api';

// shellCommand itself is tested in gateway/test/shell-command.test.ts, which also
// checks that this package's copy of it is identical to the gateway's.
describe('shellCommand (huddle start --ide cli)', () => {
  it('opens a shell as the dev user in the workspace, with the local runtime', () => {
    expect(shellCommand('podman', 'devcontainer-app', '/workspaces/app'))
      .toBe('podman exec -it -u vscode -w /workspaces/app devcontainer-app sh -c "command -v bash >/dev/null && exec bash || exec sh"');
  });
});

describe('gatewayIsLocal (which runtime the shell command may name)', () => {
  it.each(['http://localhost:3000', 'http://huddle.localhost', 'http://127.0.0.1:3000', 'http://127.1.2.3', 'http://[::1]:3000'])('is local: %s', (url) => {
    expect(gatewayIsLocal(url)).toBe(true);
  });
  it.each(['http://devbox:3000', 'https://huddle.example.org', 'http://10.0.0.5:3000', 'http://localhost.evil.org', 'not a url'])('is remote: %s', (url) => {
    expect(gatewayIsLocal(url)).toBe(false);
  });
});

describe('cliWorkdir', () => {
  it('uses the workspace of a single folder', () => {
    expect(cliWorkdir('/workspaces/app', { empty: false })).toBe('/workspaces/app');
  });

  it('leaves it out for an empty container: the config script still has to make it', () => {
    expect(cliWorkdir('/workspaces/empty', { empty: true })).toBeUndefined();
  });

  it('uses a --workspace-root that is a mount target or above one', () => {
    expect(cliWorkdir('/src', { empty: false, workspaceRoot: '/src', mountTargets: ['/src/a', '/src/b'] })).toBe('/src');
    expect(cliWorkdir('/src/a', { empty: false, workspaceRoot: '/src/a', mountTargets: ['/src/a'] })).toBe('/src/a');
  });

  it('leaves out a --workspace-root that is neither, which may not exist yet', () => {
    expect(cliWorkdir('/project', { empty: false, workspaceRoot: '/project', mountTargets: ['/src/a'] })).toBeUndefined();
    expect(cliWorkdir('/sr', { empty: false, workspaceRoot: '/sr', mountTargets: ['/src/a'] })).toBeUndefined();
  });

  it('uses the common parent the gateway picks without --workspace-root', () => {
    expect(cliWorkdir('/src', { empty: false, mountTargets: ['/src/a', '/src/b'] })).toBe('/src');
  });
});
