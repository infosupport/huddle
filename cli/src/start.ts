import fs from 'fs';
import path from 'path';
import { get, post } from './api';
import { bold, green, cyan, dim, yellow } from './utils';
import { findImageConfigs, writeAttachedContainerConfig } from './vscode';
import { ensureImageForStart } from './base-images';
import { resolveRuntime } from './runtime';

export interface StartOptions {
  ide: string;
  workspace?: string;
  mounts?: { hostPath: string; containerPath: string }[];
  workspaceRoot?: string;
  name?: string;
  image?: string;
  empty: boolean;
  vscodeConfig?: boolean;
}

type IdeName = 'rider' | 'intellij' | 'webstorm' | 'vscode';

interface BaseImageResponse {
  imageName: string;
}

interface StartResponse {
  id: string;
  containerName: string;
  /** Mount point inside the container; absent on gateways older than this CLI. */
  containerWorkspace?: string;
}

export async function runStart(opts: StartOptions): Promise<void> {
  const ide = parseIde(opts.ide);
  const hasMounts = !!opts.mounts && opts.mounts.length > 0;
  if (hasMounts && opts.workspace) {
    throw new Error('Cannot combine --workspace with --mount; use --mount for every folder instead.');
  }
  if (hasMounts && opts.empty) {
    throw new Error('Cannot combine --empty with --mount.');
  }

  const resolvedMounts = hasMounts
    ? opts.mounts!.map((m) => ({ hostPath: resolveWorkspace(m.hostPath), containerPath: validateContainerPath(m.containerPath) }))
    : undefined;
  if (resolvedMounts) {
    const seen = new Set<string>();
    for (const m of resolvedMounts) {
      if (seen.has(m.containerPath)) throw new Error(`Duplicate --mount container path: ${m.containerPath}`);
      seen.add(m.containerPath);
    }
  }

  const workspaceRoot = opts.workspaceRoot?.trim() || undefined;
  if (workspaceRoot && !hasMounts) {
    throw new Error('--workspace-root requires at least one --mount.');
  }
  if (workspaceRoot && !workspaceRoot.startsWith('/')) {
    throw new Error(`--workspace-root must be an absolute container path: "${workspaceRoot}".`);
  }

  const workspaceDir = opts.empty || hasMounts ? undefined : resolveWorkspace(opts.workspace);
  const baseName = opts.empty
    ? 'empty'
    : hasMounts
      ? (resolvedMounts![0].containerPath.split('/').filter(Boolean).pop() ?? 'workspace')
      : path.basename(workspaceDir!);
  const containerName = opts.name ? validateContainerName(opts.name) : defaultContainerName(baseName);

  console.log(`Starting ${bold(containerName)} with ${bold(ide)}...`);
  if (workspaceDir) console.log(dim(`Workspace: ${workspaceDir}`));
  if (resolvedMounts) {
    for (const m of resolvedMounts) console.log(dim(`Mount ${m.hostPath} -> ${m.containerPath}`));
    if (workspaceRoot) console.log(dim(`Open IDE at: ${workspaceRoot}`));
  }

  let imageName = opts.image;
  if (!imageName) {
    const res = await get<BaseImageResponse>(`/api/docker/base-image?ide=${encodeURIComponent(ide)}`);
    imageName = res.imageName;
    console.log(dim(`Image: ${imageName}`));
  }

  const body: {
    imageName: string;
    containerName: string;
    ideName: IdeName;
    empty?: boolean;
    workspaceDir?: string;
    mounts?: { hostPath: string; containerPath: string }[];
    containerWorkspace?: string;
  } = {
    imageName,
    containerName,
    ideName: ide,
  };

  if (opts.empty) {
    body.empty = true;
  } else if (resolvedMounts) {
    body.mounts = resolvedMounts;
    if (workspaceRoot) body.containerWorkspace = workspaceRoot;
  } else {
    body.workspaceDir = workspaceDir;
  }

  // Our base images are built on this machine; make sure this one exists before the
  // gateway starts the container (it would otherwise build it inside the request).
  let rt: string | undefined;
  try {
    rt = resolveRuntime().name;
  } catch {
    // No local container runtime (e.g. HUDDLE_URL points elsewhere): leave it to the gateway.
  }
  if (rt) await ensureImageForStart(rt, ide, imageName);

  const result = await post<StartResponse>('/api/docker/start', body);

  console.log(green(`[OK] Container started: ${result.containerName} (${result.id.slice(0, 12)})`));
  console.log();

  if (ide === 'vscode') {
    const containerWorkspace = result.containerWorkspace ?? containerWorkspacePath(workspaceDir, containerName);
    if (opts.vscodeConfig !== false) {
      configureVscodeAttach(containerName, containerWorkspace, imageName);
    }
    console.log(`Open in VS Code: ${cyan('Dev Containers: Attach to Running Container')} -> ${bold(result.containerName)}`);
    return;
  }

  await tryPrintSshLink(result.containerName);
}

/**
 * Teach VS Code which folder to open on attach. Best-effort: a failure here
 * costs one manual File > Open Folder, never the container itself.
 */
function configureVscodeAttach(containerName: string, containerWorkspace: string, imageName: string): void {
  let result;
  try {
    result = writeAttachedContainerConfig(containerName, containerWorkspace);
  } catch (err) {
    console.log(yellow(`! Could not configure VS Code: ${err instanceof Error ? err.message : String(err)}`));
    return;
  }

  for (const file of result.written) {
    console.log(dim(`VS Code will open ${containerWorkspace} on attach (${file})`));
  }
  for (const { file, reason } of result.skipped) {
    console.log(yellow(`! Left ${file} untouched: ${reason}`));
  }
  if (!result.written.length && !result.skipped.length) {
    console.log(dim('No VS Code config changes were made; if attach opens an empty window, use File > Open Folder on the container workspace.'));
  }

  // The name-level config above wins for THIS container, but a leftover
  // image-level one still misdirects every other container on the same image.
  for (const file of findImageConfigs(imageName)) {
    console.log(yellow(`! Image-level config still present: ${file} (applies to every container from this image; consider deleting it)`));
  }
}

/** Mirrors the gateway's containerWorkspacePath() for gateways that predate it. */
function containerWorkspacePath(workspaceDir: string | undefined, containerName: string): string {
  const leaf = workspaceDir
    ? workspaceDir.replace(/\\/g, '/').replace(/\/$/, '').split('/').pop() || containerName
    : containerName.replace(/^devcontainer-/, '') || containerName;
  return `/workspaces/${leaf}`;
}

// Same link as the portal's Connect IDE button: sets up sshd, the localhost
// relay and the `<name>.huddle` ssh alias (key made by the host agent), and
// returns a JetBrains Toolbox link. Best-effort: without the host agent, or on an
// older image, the portal button explains what is missing.
async function tryPrintSshLink(containerName: string): Promise<void> {
  try {
    const res = await get<{ link?: string }>(`/api/docker/containers/${encodeURIComponent(containerName)}/ssh-link`);
    if (res?.link) console.log(`Open in JetBrains Toolbox: ${cyan(res.link)}  (or: ssh ${containerName}.huddle)`);
  } catch (err: any) {
    console.log(dim(`No SSH link yet (${err?.message ?? err}); use Connect IDE in the Huddle portal.`));
  }
}

function resolveWorkspace(workspace?: string): string {
  const resolved = path.resolve(workspace ?? process.cwd());
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Workspace directory does not exist: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${resolved}`);
  }
  return resolved.replace(/[\\/]+$/, '');
}

function defaultContainerName(baseName: string): string {
  const slug = baseName.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[_.-]+|[_.-]+$/g, '');
  return `devcontainer-${slug || 'workspace'}`;
}

function validateContainerName(name: string): string {
  const trimmed = name.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(trimmed)) {
    throw new Error(`Invalid container name: ${name}`);
  }
  return trimmed;
}

function validateContainerPath(path: string): string {
  const trimmed = (path ?? '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
  if (!trimmed.startsWith('/')) {
    throw new Error(`Invalid --mount container path: "${path}". Use an absolute path, e.g. /workspace/backend.`);
  }
  return trimmed;
}

function parseIde(value: string): IdeName {
  const normalized = value.toLowerCase().replace(/[ _-]+/g, '');
  if (normalized === 'rider') return 'rider';
  if (normalized === 'vscode' || normalized === 'code') return 'vscode';
  if (normalized === 'webstorm' || normalized === 'ws') return 'webstorm';
  if (normalized === 'intellij' || normalized === 'intelij' || normalized === 'idea') return 'intellij';
  throw new Error(`Unknown IDE: ${value}. Choose intellij, rider, webstorm, or vscode.`);
}
