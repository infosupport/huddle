import { describe, it, expect } from 'vitest';
import { cliWorkdir } from '../src/start';
import { shellCommand } from '../src/shell-command';

// shellCommand itself is tested in gateway/test/shell-command.test.ts, which also
// checks that this package's copy of it is identical to the gateway's.
describe('shellCommand (huddle start --ide cli)', () => {
  it('opens a shell as the dev user in the workspace, with the local runtime', () => {
    expect(shellCommand('podman', 'devcontainer-app', '/workspaces/app'))
      .toBe('podman exec -it -u vscode -w /workspaces/app devcontainer-app sh -c "command -v bash >/dev/null && exec bash || exec sh"');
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
