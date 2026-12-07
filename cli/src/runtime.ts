import { execSync } from 'child_process';

export type RuntimeName = 'docker' | 'podman' | 'wslc';

export interface ContainerRuntime {
  name: RuntimeName;
  /**
   * Path to the container socket AS SEEN BY THE ENGINE, i.e. the bind-mount
   * source for /var/run/docker.sock. For VM-based engines this is a path inside
   * the VM, not necessarily a path on the host where the CLI runs.
   */
  socketPath: string;
  /** Name of the default bridge network ('bridge' for Docker, 'podman' for Podman). */
  defaultNetwork: string;
  /**
   * Does the engine run in a VM (Podman machine, Docker Desktop) instead of
   * natively on the host? Determines whether bind-sources such as
   * /tmp/dc-sockets must be created inside the VM: Docker Desktop creates a
   * missing source itself, Podman does not — then we have to create it inside
   * the VM via `podman machine ssh`.
   */
  isRemote: boolean;
  /**
   * Extra `--security-opt` flags for the huddle container. Rootless Podman
   * gives its socket a SELinux label; without `label=disable` the
   * (SELinux-confined) huddle process is not allowed to access the socket.
   * Docker does not need this (empty).
   */
  securityOpts: string[];
}

function commandOutput(cmd: string): string | undefined {
  try {
    return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return undefined;
  }
}

function isAvailable(runtime: RuntimeName): boolean {
  // 'info' only succeeds if the daemon/machine is actually reachable. wslc has
  // no 'info' subcommand at all (it exits with "Unrecognized command"), so use
  // 'list' there instead — it equally requires a reachable daemon to succeed.
  const probe = runtime === 'wslc' ? 'list' : 'info';
  return commandOutput(`${runtime} ${probe}`) !== undefined;
}

/**
 * Determines the REAL engine behind a command, or undefined if the engine is
 * not reachable. Do not trust the command name: `docker` is often a
 * symlink/shim to Podman (podman-docker), and Podman then even emulates
 * `docker --version`. Podman's `info`, on the other hand, has the field
 * Host.ServiceIsRemote; Docker's info schema does not. That is a reliable
 * distinction that also works through the shim.
 */
function detectEngine(command: RuntimeName): RuntimeName | undefined {
  if (commandOutput(`${command} info --format "{{.Host.ServiceIsRemote}}"`) !== undefined) {
    return 'podman';
  }
  if (isAvailable(command)) return command;
  return undefined;
}

function podmanSocketPath(): string {
  // Podman knows where its own (rootless or rootful) socket lives.
  const reported = commandOutput(`podman info --format "{{.Host.RemoteSocket.Path}}"`);
  if (reported) {
    return reported.replace(/^unix:\/\//, '');
  }
  return '/run/podman/podman.sock';
}

/**
 * Extracts the unix socket path from the JSON of `docker context inspect`. The
 * active context determines which engine the `docker` command talks to; Rancher
 * Desktop (dockerd/moby mode) sets a `rancher-desktop` context whose
 * `Endpoints.docker.Host` points to `unix:///<home>/.rd/docker.sock` instead of
 * the default `/var/run/docker.sock`.
 *
 * The result is only used to DETECT the engine (see buildRuntime), never as a
 * bind-mount source: a context socket is the path the CLI uses to reach the
 * daemon, which for VM-based engines is a host-side forwarder that the daemon
 * itself cannot mount.
 *
 * Pure function so we can test the parsing in isolation. Returns `null` for
 * non-parsable input or a non-unix endpoint (npipe:// on Windows,
 * tcp:// / ssh:// remote), because those cannot be bind-mounted as a file path.
 */
export function parseDockerContextSocket(json: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  // `docker context inspect` returns an array; one context is one element.
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  const host = (entry as { Endpoints?: { docker?: { Host?: unknown } } } | null | undefined)
    ?.Endpoints?.docker?.Host;
  if (typeof host !== 'string' || !host.startsWith('unix://')) return null;
  const path = host.slice('unix://'.length);
  if (!path.startsWith('/')) return null;
  // The `Host` from `docker context inspect` is attacker-influenceable (whoever
  // can create/activate a docker context controls the value). The path is only
  // used for detection now, but keep it as defense in depth should it ever reach
  // a shell command again: restrict it to characters that occur in a real
  // socket path: allow spaces (legal in e.g. macOS `/Users/First Last/.rd/...`)
  // but never the metacharacters that stay dangerous inside double quotes
  // ($, backtick, ", \) or the command separators (;, |, &, (), newline).
  if (!/^[A-Za-z0-9._/ -]+$/.test(path)) return null;
  return path;
}

/** Recognizes the Rancher Desktop socket path (dockerd/moby mode): `~/.rd/docker.sock`. */
export function isRancherDesktopSocket(socketPath: string | null | undefined): boolean {
  return typeof socketPath === 'string' && /(^|\/)\.rd\/docker\.sock$/.test(socketPath);
}

/** Socket path of the active docker context, or undefined if it cannot be queried. */
function dockerContextSocket(): string | undefined {
  const json = commandOutput('docker context inspect');
  if (!json) return undefined;
  return parseDockerContextSocket(json) ?? undefined;
}

/**
 * Determines the docker socket to bind-mount (as seen by the engine) and
 * whether the engine runs in a VM, given the active context's socket.
 *
 * Rancher Desktop (dockerd/moby mode) looks like an ordinary Docker engine, but
 * its context points to `~/.rd/docker.sock`. That is a host-side forwarder into
 * the Lima VM that only the CLI can use: bind-mount sources are resolved by
 * dockerd INSIDE the VM, where that file is not a usable socket (dockerd then
 * tries to mkdir it: "operation not supported"). Inside the VM dockerd listens
 * on the standard /var/run/docker.sock, so we always mount that — the same
 * engine-side reasoning as for /tmp/dc-sockets in init.ts.
 *
 * Pure function so we can test it without a daemon.
 */
export function dockerMountSocket(
  contextSocket: string | null | undefined,
  platform: NodeJS.Platform,
): { socketPath: string; isRemote: boolean } {
  return {
    socketPath: platform === 'win32' ? '//var/run/docker.sock' : '/var/run/docker.sock',
    // Docker Desktop (macOS/Windows) and Rancher Desktop (every OS, Lima/WSL)
    // run in a VM; native Docker on Linux does not.
    isRemote: isRancherDesktopSocket(contextSocket) || platform !== 'linux',
  };
}

function podmanIsRemote(): boolean {
  // On macOS/Windows Podman always runs in a `podman machine` VM; on Linux too
  // the client can point at a remote socket. `ServiceIsRemote` is the
  // authoritative source.
  return commandOutput(`podman info --format "{{.Host.ServiceIsRemote}}"`) === 'true';
}

function buildRuntime(name: RuntimeName): ContainerRuntime {
  if (name === 'podman') {
    return {
      name,
      socketPath: podmanSocketPath(),
      defaultNetwork: 'podman',
      isRemote: podmanIsRemote(),
      securityOpts: ['label=disable'],
    };
  }
  // The active docker context only tells us WHICH engine this is (Rancher
  // Desktop or not); the mount source is always the engine-side socket. See
  // dockerMountSocket().
  const { socketPath, isRemote } = dockerMountSocket(dockerContextSocket(), process.platform);
  return {
    name,
    socketPath,
    defaultNetwork: 'bridge',
    isRemote,
    securityOpts: [],
  };
}

export function parseRuntimeName(value: string): RuntimeName {
  const normalized = value.toLowerCase().trim();
  if (normalized === 'docker' || normalized === 'podman' || normalized === 'wslc') return normalized;
  throw new Error(`Unknown container runtime: ${value}. Choose docker, podman or wslc.`);
}

/**
 * Determines which container runtime to use.
 * An explicit choice (via --runtime or HUDDLE_RUNTIME) wins; otherwise it is
 * auto-detected: Docker first, then Podman, then wslc.
 */
export function resolveRuntime(explicit?: string): ContainerRuntime {
  const requested = explicit ?? process.env.HUDDLE_RUNTIME;
  if (requested) {
    const name = parseRuntimeName(requested);
    if (!isAvailable(name)) {
      throw new Error(`Container runtime '${name}' is not available. Is the daemon/machine running?`);
    }
    return buildRuntime(name);
  }

  // Auto-detection: first look behind the docker command (which may be a
  // Podman shim or Docker), then at podman, and finally at wslc. This way a
  // real Docker engine wins if there is one, while we also recognize Podman when
  // it poses as docker and fall back to wslc when neither is available.
  const detected = detectEngine('docker') ?? detectEngine('podman') ?? detectEngine('wslc');
  if (detected) return buildRuntime(detected);

  throw new Error(
    'No working container runtime found. Install and start Docker, Podman or wslc,\n' +
    'or pick one explicitly with --runtime <docker|podman|wslc> or the HUDDLE_RUNTIME env var.',
  );
}
