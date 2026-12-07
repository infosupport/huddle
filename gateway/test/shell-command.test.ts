import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { cliShellCommand, shellCommand } from '../src/shell-command';

const SHELL = 'sh -c "command -v bash >/dev/null && exec bash || exec sh"';

describe('shellCommand', () => {
  it('opens a shell as the dev user in the workspace, with the given engine', () => {
    expect(shellCommand('podman', 'dc', '/workspaces/app')).toBe(`podman exec -it -u vscode -w /workspaces/app dc ${SHELL}`);
  });

  it('double-quotes a path with spaces, which works in every shell including cmd', () => {
    expect(shellCommand('docker', 'dc', '/workspaces/my app')).toBe(`docker exec -it -u vscode -w "/workspaces/my app" dc ${SHELL}`);
  });

  it('single-quotes a path with !, which bash would read inside double quotes', () => {
    expect(shellCommand('docker', 'dc', '/workspaces/wow!')).toBe(`docker exec -it -u vscode -w '/workspaces/wow!' dc ${SHELL}`);
  });

  it('double-quotes a lone %, but leaves out -w for %NAME%, which cmd expands inside any quotes', () => {
    expect(shellCommand('docker', 'dc', '/workspaces/50% off')).toBe(`docker exec -it -u vscode -w "/workspaces/50% off" dc ${SHELL}`);
    expect(shellCommand('docker', 'dc', '/workspaces/50%PATH%')).toBe(`docker exec -it -u vscode dc ${SHELL}`);
  });

  // The gateway refuses these in a workspace path; a hand-labelled container may have them.
  it.each(['/w/a"b', "/w/it's", '/w/a`b', '/w/$x', '/w/a\\b'])('leaves out -w for %s', (dir) => {
    expect(shellCommand('docker', 'dc', dir)).toBe(`docker exec -it -u vscode dc ${SHELL}`);
  });

  it('leaves out -w without a workdir', () => {
    expect(shellCommand('docker', 'dc')).toBe(`docker exec -it -u vscode dc ${SHELL}`);
  });
});

describe('cliShellCommand', () => {
  it('is there only for a cli devcontainer', () => {
    expect(cliShellCommand('docker', 'dc', { 'com.devcontainer.ide': 'vscode' })).toBeUndefined();
    expect(cliShellCommand('docker', 'dc', undefined)).toBeUndefined();
  });

  it('uses the workspace label', () => {
    expect(cliShellCommand('podman', 'dc', { 'com.devcontainer.ide': 'cli', 'com.intellij.devcontainer.workspace.path': '/workspaces/app' }))
      .toBe(`podman exec -it -u vscode -w /workspaces/app dc ${SHELL}`);
  });
});

// `huddle start --ide cli` and the portal must show the same command.
describe('the CLI copy (cli/src/shell-command.ts)', () => {
  it('is identical to this one', () => {
    const read = (p: string) => fs.readFileSync(path.resolve(__dirname, p), 'utf8').replace(/\r\n/g, '\n');
    expect(read('../../cli/src/shell-command.ts')).toBe(read('../src/shell-command.ts'));
  });
});
