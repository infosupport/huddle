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
}

export interface DockerImage {
  id: string;
  name: string;
  tag: string;
  size: number;
  created: number;
  ide?: IdeName;
}

export type IdeName = 'vscode' | 'rider' | 'intellij' | 'webstorm';

/** The IDEs a devcontainer can be started with, most widely used first (same order as the CLI). */
export const IDE_OPTIONS: readonly { value: IdeName; label: string }[] = [
  { value: 'vscode', label: 'VS Code' },
  { value: 'rider', label: 'Rider' },
  { value: 'intellij', label: 'IntelliJ IDEA' },
  { value: 'webstorm', label: 'WebStorm' },
];
