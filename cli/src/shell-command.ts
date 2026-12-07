// The command that opens a shell in a `cli` devcontainer (no IDE). The CLI has a
// copy of this file (cli/src/shell-command.ts) for `huddle start --ide cli`; the
// gateway's copy feeds the portal's container page. The two must stay identical:
// gateway/test/shell-command.test.ts fails when they differ. Keep it free of imports.

/**
 * `<runtime> exec -it -u vscode [-w <workdir>] <name> <shell>`: bash where the
 * image has it, sh otherwise (an Alpine-based custom image may have no bash).
 * Without a usable `workdir` the shell starts in the image's working directory.
 */
export function shellCommand(runtime: string, containerName: string, workdir?: string): string {
  const dir = workdir === undefined ? undefined : shellArg(workdir);
  // Double quotes: nothing in it expands in bash, zsh, PowerShell or cmd.
  const shell = 'sh -c "command -v bash >/dev/null && exec bash || exec sh"';
  return `${runtime} exec -it -u vscode ${dir ? `-w ${dir} ` : ''}${containerName} ${shell}`;
}

/**
 * A workspace path as one shell argument that means the same in bash, zsh,
 * PowerShell and cmd, or undefined when there is no such quoting.
 */
function shellArg(s: string): string | undefined {
  // The gateway refuses a workspace path with these (containerPathError), so only a
  // container labelled by hand gets here; it gets no -w rather than a wrong one.
  if (/["'`$\\]/.test(s)) return undefined;
  // cmd expands %NAME% inside any quotes, and no escape for it reads the same in the
  // other shells: such a path gets no -w either.
  if (/%[^%]+%/.test(s)) return undefined;
  if (/^[\w./-]+$/.test(s)) return s;
  // Double quotes keep spaces together everywhere, but bash and zsh still read ! in
  // them; single quotes are literal in all but cmd.
  return s.includes('!') ? `'${s}'` : `"${s}"`;
}

/** The shell command for a container's labels, or undefined when it is not a `cli` devcontainer. */
export function cliShellCommand(runtime: string, containerName: string, labels: Record<string, string> | undefined): string | undefined {
  if (labels?.['com.devcontainer.ide'] !== 'cli') return undefined;
  return shellCommand(runtime, containerName, labels['com.intellij.devcontainer.workspace.path'] || undefined);
}
