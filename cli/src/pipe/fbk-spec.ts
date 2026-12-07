// `fbk.spec`: the `.firebrick.yml` of one project folder, for the gateway to see
// a Firebrick sandbox's network rules before it starts it (docs/host-pipe.md,
// "fbk egress"). Only that one file, in a folder held to the same rules as
// tool.run's cwd (absolute, existing, links followed, never in ~/.huddle).

import { readFolderFile } from './tools';
import { CONFIG_DIR } from '../config';

/** The spec is a small hand-edited file; anything bigger is not one. */
export const MAX_SPEC_BYTES = 64 * 1024;

export function fbkSpec(args: Record<string, unknown>, huddleHome: string = CONFIG_DIR): { text: string | null } {
  return { text: readFolderFile(args.cwd, '.firebrick.yml', MAX_SPEC_BYTES, huddleHome) };
}
