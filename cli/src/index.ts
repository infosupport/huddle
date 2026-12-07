#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import { setBaseUrl, ApiError } from './api';
import { runStart } from './start';
import { runProjectRules, type Mode } from './project-rules';
import { runExtensionList, runExtensionInstall, runExtensionRemove } from './extension';
import { runFirewallList, runFirewallAdd, runFirewallDelete, runFirewallExport, runFirewallImport, runFirewallGroup, runFirewallFolder } from './firewall';
import { runInit } from './init';
import { runMigrate } from './migrate';
import { runTriageAgent } from './triage-agent';
import { runUpdateAgent } from './update-agent';
import { runPipe } from './pipe/command';
import { resolveImages } from './images';
import { buildImages, printStatus } from './base-images';
import { imageTag, readConfig } from './config';
import { runConfig } from './config-command';
import { parseIde, resolveDefaultIde } from './ide';
import { resolveRuntime } from './runtime';
import { cliVersion } from './self-update';
import { dim } from './utils';
import {
  ensureCliForChannel,
  parseIssueNumber,
  runExperimentReset,
  runExperimentStatus,
  runExperimentUse,
} from './experiment';

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
  mounts: string[];
}

const VALUE_FLAGS = new Set(['url', 'ide', 'name', 'image', 'workspace', 'container', 'status', 'runtime', 'experiment', 'path', 'ca-path', 'output', 'out', 'workspace-root']);
const BOOLEAN_FLAGS = new Set(['help', 'h', 'empty', 'apply-project-rules', 'decline-project-rules', 'i', 'interactive', 'version', 'v', 'deny', 'docker-socket', 'force', 'replace', 'no-vscode-config']);
const COMMANDS = new Set(['start', 'project-rules', 'config', 'firewall', 'fw', 'extension', 'ext', 'init', 'restart', 'experiment', 'migrate', 'pipe', 'update-agent', 'triage-agent', 'images', 'help', 'version']);

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const mounts: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }

    if (arg.startsWith('--')) {
      const raw = arg.slice(2);
      const eq = raw.indexOf('=');
      const name = eq >= 0 ? raw.slice(0, eq) : raw;
      if (!name) throw new Error(`Invalid option: ${arg}`);

      // Repeatable, unlike every other value flag (one `--mount host=container` per folder).
      if (name === 'mount') {
        let value: string;
        if (eq >= 0) {
          value = raw.slice(eq + 1);
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith('-')) {
            throw new Error('Option --mount expects a value (host=container)');
          }
          value = next;
          i++;
        }
        mounts.push(value);
        continue;
      }

      if (eq >= 0) {
        flags[name] = raw.slice(eq + 1);
      } else if (VALUE_FLAGS.has(name)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new Error(`Option --${name} expects a value`);
        }
        flags[name] = next;
        i++;
      } else {
        flags[name] = true;
      }
      continue;
    }

    if (arg.startsWith('-') && arg !== '-') {
      const raw = arg.slice(1);
      if ([...raw].every((c) => BOOLEAN_FLAGS.has(c))) {
        for (const c of raw) flags[c] = true;
      } else if (raw.length === 1 && VALUE_FLAGS.has(raw)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new Error(`Option -${raw} expects a value`);
        }
        flags[raw] = next;
        i++;
      } else {
        throw new Error(`Unknown option: ${arg}`);
      }
      continue;
    }

    positional.push(arg);
  }

  return { positional, flags, mounts };
}

function parseMountFlag(raw: string): { hostPath: string; containerPath: string } {
  const eq = raw.indexOf('=');
  if (eq <= 0) throw new Error(`Invalid --mount value "${raw}", expected host=container`);
  return { hostPath: raw.slice(0, eq), containerPath: raw.slice(eq + 1) };
}

function readVersion(): string {
  // npm always includes package.json in the published tarball, and it holds the
  // version published by CI (GitVersion) to the packages registry.
  // dist/index.js -> ../package.json.
  try {
    const pkgPath = path.join(__dirname, '..', 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string') return pkg.version;
  } catch {
    // fall back to 'unknown' below
  }
  return 'unknown';
}

function printHelp(): void {
  console.log(`
Usage:
  huddle [options] [folder]          Start a devcontainer in the current or given folder
  huddle start [options] [folder]    Explicitly start a devcontainer
  huddle project-rules [container]   Review a devcontainer's huddle.json rule changes
                                     again (e.g. after a git pull)
  huddle init [options]              Pull the Huddle + devcontainer base images and
                                     start them via Docker or Podman
  huddle restart                     Recreate the gateway (e.g. to mount a changed
                                     team firewall-rules folder)
  huddle config [list]               Show your Huddle settings (~/.huddle/config.json)
  huddle config get <key>            Print one setting
  huddle config set <key> <value>    Change a setting, e.g. huddle config set default-ide vscode
                                     (default-ide; also on the portal's Settings page)
  huddle config unset <key>          Back to the built-in default
  huddle migrate [folder]            Wire an existing docker-compose devcontainer
                                     behind Huddle by generating an override file
  huddle pipe status                 Show whether the host pipe is online (lets the
                                     portal browse host folders and run sbx)
  huddle pipe start|stop             Start (or replace) / stop the host pipe in the
                                     background (huddle init starts it for you)
  huddle pipe serve                  Run the host pipe in the foreground (debugging)
  huddle firewall list [options]     Show firewall requests
  huddle fw list [options]           Alias for firewall list
  huddle firewall add <domain>       Add a custom firewall rule (wildcards
                                     supported: *.example.com and /path/*)
  huddle firewall delete <id>        Delete a firewall rule by id (or domain;
                                     narrow with --container)
  huddle firewall export [options]   Export firewall rules as JSON
  huddle firewall import <file>      Import firewall rules from a JSON file
  huddle firewall group list         List firewall groups (#69)
  huddle firewall group export <name>  Export a group as JSON (--out <file>)
  huddle firewall group import <file>  Import a group (--replace to mirror)
  huddle firewall group apply <name>   Apply a group (--container <id> or global)
  huddle firewall folder set <path>  Set the team-managed rules folder
  huddle firewall folder reload      Re-read the team-managed rules folder
  huddle firewall folder sync        Write the portal's groups back to the folder
  huddle update-agent [PR]           Let Claude fix Renovate PRs whose CI is red,
                                     inside an airlocked devcontainer (needs gh and
                                     CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY)
  huddle triage-agent [PR]           Let Claude analyse open PRs labelled security
                                     and comment its impact analysis, inside an
                                     airlocked devcontainer (same requirements)
  huddle extension list              List installed gateway extensions
  huddle ext list                    Alias for extension list
  huddle extension install <dir>     Install or update the extension in a folder
                                     (--force replaces another extension with the
                                     same id, --restart reloads the gateway process
                                     on the engine that runs Huddle, or --runtime)
  huddle extension remove <id>       Remove an installed extension
  huddle experiment use <nr>         Activate the experimental build of issue/PR <nr>
                                     and run init
  huddle experiment reset            Back to the stable release
  huddle experiment status           Show the active channel and CLI version
  huddle images build [--refresh]    Build the devcontainer base images on this machine
                                     (--refresh: rebuild with the latest Claude Code,
                                     Codex and Copilot CLIs; --ide <ide>: one IDE only)
  huddle images status               Show which base images are present

Init options:
  --runtime <docker|podman|wslc>     Container runtime (default: auto-detected;
                                     also via the HUDDLE_RUNTIME env var)
  --experiment <nr>                  Use the experimental build of issue/PR <nr>
                                     (same as "huddle experiment use <nr>")

Start options:
  --ide <vscode|rider|intellij|webstorm|cli>
                                     IDE (default: the default-ide setting, which is
                                     intellij unless changed); cli: no IDE, work in a
                                     shell inside the container
  --workspace <path>                 Workspace directory (default: current directory)
  --mount <host>=<container>         Mount a host folder at an absolute container path, e.g.
                                     C:/projects/my-repo/backend=/workspace/backend
                                     (repeatable; cannot combine with --workspace/--empty)
  --workspace-root <path>            Container path the IDE opens as project root when using
                                     --mount (default: common parent of the mount targets)
  --name <name>                      Container name (default: devcontainer-<foldername>)
  --image <image>                    Use a specific image. Any Debian/Ubuntu/Alpine image works:
                                     Huddle builds it once with its own layer on top
  --empty                            Empty container without a workspace
  --apply-project-rules              Make the container's rules match huddle.json unasked:
                                     apply its changes (also ones declined before) and
                                     remove the rules it doesn't list; a rule two files
                                     want differently waits for you
  --decline-project-rules            Decline all of them unasked (default: ask; without
                                     a terminal they wait for a review)
  --no-vscode-config                 Do not write the per-container attach config
                                     that makes VS Code open the workspace folder

Update-agent options:
  --dry-run                          Fix and verify, but print the diff instead of
                                     pushing or commenting
  --keep                             Keep the agent container and its folder
                                     (~/.huddle/update-agent) for inspection
  --skip-majors                      Skip PRs Renovate labelled 'major'
  --out <dir>                        Write each run's network log to <dir>
                                     (pr-<n>-network.json)

Triage-agent options:
  --dry-run                          Analyse, but print the comment instead of posting it
  --keep                             Keep the agent container and its folder
                                     (~/.huddle/triage-agent) for inspection
  --out <dir>                        Write each run's network log (pr-<n>-network.json)
                                     and any analysis that must stay private
                                     (pr-<n>-private.md) to <dir>

Migrate options:
  --ca-path <path>                   Where the Huddle CA lands in the container
                                     (NODE_EXTRA_CA_CERTS; default /home/vscode/.huddle-ca.crt)
  --docker-socket                    Also wire the filtered Docker socket + DOCKER_HOST
                                     (requires gateway socket pre-provisioning; see docs)
  --output <path>                    Override file to write
                                     (default: docker-compose.huddle.yml next to the source)
  --force                            Overwrite an existing override file

Firewall options:
  -i, --interactive                  Interactively approve/deny (list)
  --container <name>                 Filter by (list) / scope to (add) a container
                                     (or __global__). On import: remap all rules
                                     to this scope
  --status <requested|allow|deny>    Filter by status (default: requested)

Firewall add options:
  --path <pattern>                   Path pattern; * matches within a segment,
                                     a trailing * spans deeper segments
                                     (e.g. /_packaging/*/nuget/v3/*)
  --deny                             Create a block rule (default: allow)

Firewall export/import options:
  --out <file>                       Write export to a file (default: stdout)
  --replace                          Import in replace mode: wipe the target
                                     scope first (default: merge/upsert)

Global options:
  --url <url>                        Huddle URL (default: http://localhost:3000)
                                     Or via the HUDDLE_URL env var
  --help, -h                         Show help
  --version, -v                      Show version (as published to
                                     GitHub packages)
`);
}

async function main(): Promise<void> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    console.error('Run "huddle --help" for help.');
    process.exit(1);
  }

  const { positional, flags, mounts } = parsed;
  const [cmd, sub] = positional;

  if (flagBool(flags, 'version', 'v') || cmd === 'version') {
    console.log(readVersion());
    return;
  }

  if (flagBool(flags, 'help', 'h') || cmd === 'help') {
    printHelp();
    return;
  }

  const url = flagString(flags, 'url') ?? process.env.HUDDLE_URL ?? 'http://localhost:3000';
  setBaseUrl(url);

  const startsWithExistingPath = cmd !== undefined && !COMMANDS.has(cmd) && fs.existsSync(path.resolve(cmd));
  if (!cmd || cmd === 'start' || startsWithExistingPath) {
    const startArgs = cmd === 'start' ? positional.slice(1) : startsWithExistingPath ? positional : [];
    if (startArgs.length > 1 && !flagString(flags, 'workspace')) {
      throw new Error(`Too many start arguments: ${startArgs.slice(1).join(' ')}`);
    }

    await runStart({
      ide: flagString(flags, 'ide') ?? resolveDefaultIde(readConfig()),
      workspace: flagString(flags, 'workspace') ?? startArgs[0],
      mounts: mounts.length ? mounts.map(parseMountFlag) : undefined,
      workspaceRoot: flagString(flags, 'workspace-root'),
      name: flagString(flags, 'name'),
      image: flagString(flags, 'image'),
      empty: flagBool(flags, 'empty'),
      vscodeConfig: !flagBool(flags, 'no-vscode-config'),
      projectRules: projectRulesMode(flags),
    });
    return;
  }

  if (cmd === 'project-rules') {
    await runProjectRules(sub, projectRulesMode(flags));
    return;
  }

  if (cmd === 'init') {
    // Shows the exact CLI build, so with experiments it's immediately visible
    // which version is running.
    console.log(dim(`CLI version: ${cliVersion()} (Node ${process.version}, ${process.platform}/${process.arch})`));

    const initOpts = { runtime: flagString(flags, 'runtime') };
    const experimentFlag = flagString(flags, 'experiment');
    if (experimentFlag !== undefined) {
      await runExperimentUse(parseIssueNumber(experimentFlag), initOpts);
      return;
    }
    // While an experiment is active, the CLI itself must also run on the matching
    // version; if needed this installs the right version and restarts the
    // process itself (in which case it does not return).
    ensureCliForChannel(process.argv.slice(2));
    await runInit(initOpts, resolveImages());
    return;
  }

  if (cmd === 'restart') {
    // Stop + recreate the gateway (runInit does `rm -f` first) so changed team
    // folders get mounted. The portal writes the paths straight into the mounted
    // ~/.huddle/config.json, so runInit already reads the latest values here.
    const initOpts = { runtime: flagString(flags, 'runtime') };
    ensureCliForChannel(process.argv.slice(2));
    await runInit(initOpts, resolveImages());
    return;
  }

  if (cmd === 'images') {
    const subCmd = sub ?? 'status';
    const rt = resolveRuntime(flagString(flags, 'runtime')).name;
    // The background build from `huddle init` passes the channel tag explicitly.
    const tag = process.env.HUDDLE_IMAGES_TAG?.trim() || imageTag();
    if (subCmd === 'build') {
      // Same names and aliases as `huddle start --ide`; an unknown IDE throws.
      const ideFlag = flagString(flags, 'ide');
      const ide = ideFlag !== undefined ? parseIde(ideFlag) : undefined;
      const ok = buildImages({ rt, tag, ides: ide ? [ide] : undefined, refresh: flagBool(flags, 'refresh') });
      if (!ok) process.exit(1);
    } else if (subCmd === 'status') {
      printStatus(rt, tag);
    } else {
      console.error(`Unknown images subcommand: ${subCmd}`);
      console.error('Usage: huddle images <build [--refresh] [--ide <ide>]|status>');
      process.exit(1);
    }
    return;
  }

  if (cmd === 'experiment') {
    const subCmd = sub ?? 'status';
    if (subCmd === 'use') {
      await runExperimentUse(parseIssueNumber(positional[2]), { runtime: flagString(flags, 'runtime') });
    } else if (subCmd === 'reset') {
      await runExperimentReset();
    } else if (subCmd === 'status') {
      runExperimentStatus();
    } else {
      console.error(`Unknown experiment subcommand: ${subCmd}`);
      console.error('Usage: huddle experiment <use <nr>|reset|status>');
      process.exit(1);
    }
    return;
  }

  if (cmd === 'firewall' || cmd === 'fw') {
    const subCmd = sub ?? 'list';
    if (subCmd === 'list') {
      await runFirewallList({
        interactive: flagBool(flags, 'i', 'interactive'),
        container: flagString(flags, 'container'),
        status: flagString(flags, 'status'),
      });
    } else if (subCmd === 'add') {
      await runFirewallAdd({
        domain: positional[2],
        path: flagString(flags, 'path'),
        deny: flagBool(flags, 'deny'),
        container: flagString(flags, 'container'),
      });
    } else if (subCmd === 'delete' || subCmd === 'remove' || subCmd === 'rm') {
      await runFirewallDelete({
        target: positional[2],
        container: flagString(flags, 'container'),
      });
    } else if (subCmd === 'export') {
      await runFirewallExport({
        container: flagString(flags, 'container'),
        out: flagString(flags, 'out'),
      });
    } else if (subCmd === 'import') {
      const file = positional[2];
      if (!file) {
        console.error('Usage: huddle firewall import <file> [--replace] [--container <id>]');
        process.exit(1);
      }
      await runFirewallImport({
        file,
        replace: flagBool(flags, 'replace'),
        container: flagString(flags, 'container'),
      });
    } else if (subCmd === 'group' || subCmd === 'groups') {
      await runFirewallGroup({
        action: positional[2],
        arg: positional[3],
        out: flagString(flags, 'out'),
        replace: flagBool(flags, 'replace'),
        container: flagString(flags, 'container'),
      });
    } else if (subCmd === 'folder') {
      await runFirewallFolder({ action: positional[2], path: positional[3] });
    } else {
      console.error(`Unknown firewall subcommand: ${subCmd}`);
      process.exit(1);
    }
    return;
  }

  if (cmd === 'extension' || cmd === 'ext') {
    const subCmd = sub ?? 'list';
    if (subCmd === 'list') {
      await runExtensionList();
    } else if (subCmd === 'install') {
      const dir = positional[2];
      if (!dir) {
        console.error('Usage: huddle extension install <dir> [--force] [--restart] [--runtime <docker|podman>]');
        process.exit(1);
      }
      await runExtensionInstall(dir, {
        force: flagBool(flags, 'force'),
        restart: flagBool(flags, 'restart'),
        runtime: flagString(flags, 'runtime'),
      });
    } else if (subCmd === 'remove' || subCmd === 'rm') {
      const id = positional[2];
      if (!id) {
        console.error('Usage: huddle extension remove <id>');
        process.exit(1);
      }
      await runExtensionRemove(id);
    } else {
      console.error(`Unknown extension subcommand: ${subCmd}`);
      console.error('Usage: huddle extension <list|install <dir>|remove <id>>');
      process.exit(1);
    }
    return;
  }

  if (cmd === 'pipe') {
    await runPipe({ action: sub });
    return;
  }

  if (cmd === 'config') {
    runConfig({ action: sub, key: positional[2], value: positional[3] });
    return;
  }

  if (cmd === 'update-agent') {
    await runUpdateAgent({
      pr: positional[1] !== undefined ? parseIssueNumber(positional[1]) : undefined,
      dryRun: flagBool(flags, 'dry-run'),
      keep: flagBool(flags, 'keep'),
      skipMajors: flagBool(flags, 'skip-majors'),
      out: flagString(flags, 'out'),
      runtime: flagString(flags, 'runtime'),
    });
    return;
  }

  if (cmd === 'triage-agent') {
    await runTriageAgent({
      pr: positional[1] !== undefined ? parseIssueNumber(positional[1]) : undefined,
      dryRun: flagBool(flags, 'dry-run'),
      keep: flagBool(flags, 'keep'),
      out: flagString(flags, 'out'),
      runtime: flagString(flags, 'runtime'),
    });
    return;
  }

  if (cmd === 'migrate') {
    await runMigrate({
      path: positional[1],
      caPath: flagString(flags, 'ca-path'),
      dockerSocket: flagBool(flags, 'docker-socket'),
      output: flagString(flags, 'output'),
      force: flagBool(flags, 'force'),
      runtime: flagString(flags, 'runtime'),
    });
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  console.error('Run "huddle --help" for help.');
  process.exit(1);
}

function flagString(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = flags[name];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function flagBool(flags: Record<string, string | boolean>, ...names: string[]): boolean {
  return names.some((name) => flags[name] === true);
}

function projectRulesMode(flags: Record<string, string | boolean>): Mode {
  const apply = flagBool(flags, 'apply-project-rules');
  if (apply && flagBool(flags, 'decline-project-rules')) throw new Error('Choose --apply-project-rules or --decline-project-rules, not both.');
  return apply ? 'apply' : flagBool(flags, 'decline-project-rules') ? 'decline' : 'ask';
}

main().catch((err: Error) => {
  console.error(`Error: ${err.message ?? err}`);
  if (err instanceof ApiError && err.message.includes('Cannot reach Huddle API')) {
    console.error('\nHuddle does not appear to be running. Start it with:\n  huddle init');
  }
  process.exit(1);
});
