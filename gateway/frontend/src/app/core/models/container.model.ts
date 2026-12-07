import { Rule } from './rule.model';
import { Grant } from './grant.model';

export type ContainerStatus = 'running' | 'stopped' | 'rogue';

export interface Container {
  id: string;
  name: string;
  image: string;
  status: string;
  created: number;
  workspacePath?: string;
  mounts?: { hostPath: string; containerPath: string }[];
  presentableName?: string;
  inNetwork?: boolean;
  huddleInNetwork?: boolean;
  ipAddress?: string;
  labels?: Record<string, string>;
  Labels?: Record<string, string>;
  airlocked?: boolean;
}

export interface ContainerDetail extends Container {
  rules: Rule[];
  globalRules: Rule[];
  grant?: Grant;
  huddleInNetwork?: boolean;
  /** Only for a `cli` devcontainer: the command that opens a shell in it. */
  shellCommand?: string;
}

export interface DockerImage {
  id: string;
  name: string;
  tag: string;
  size: number;
  created: number;
  ide?: IdeName;
}

/** The IDEs a devcontainer can be started with, most widely used first (same order as the CLI). */
export const IDE_OPTIONS = [
  { value: 'vscode', label: 'VS Code' },
  { value: 'rider', label: 'Rider' },
  { value: 'intellij', label: 'IntelliJ IDEA' },
  { value: 'webstorm', label: 'WebStorm' },
  // No IDE backend: you work in a terminal inside the container.
  { value: 'cli', label: 'CLI (no IDE)' },
] as const;

export type IdeName = typeof IDE_OPTIONS[number]['value'];
