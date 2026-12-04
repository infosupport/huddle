// `fbk.spec`: the `.firebrick.yml` of one project folder, for the gateway to see
// a Firebrick sandbox's network rules before it starts it (docs/host-pipe.md,
// "fbk egress"). Only that one file, in a folder held to the same rules as
// tool.run's cwd (absolute, existing, links followed, never in ~/.huddle).

import fs from 'fs';
import path from 'path';
import { PipeError } from './protocol';
import { checkToolCwd } from './tools';
import { CONFIG_DIR } from '../config';

/** The spec is a small hand-edited file; anything bigger is not one. */
export const MAX_SPEC_BYTES = 64 * 1024;
const SPEC_FILE = '.firebrick.yml';

export function fbkSpec(args: Record<string, unknown>, huddleHome: string = CONFIG_DIR): { text: string | null } {
  const dir = checkToolCwd(args.cwd, huddleHome);
  const file = path.join(dir, SPEC_FILE);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { text: null };
  }
  // The file itself, not a link to somewhere else on the host.
  if (!st.isFile()) throw new PipeError('bad_request', `${SPEC_FILE} is not a regular file`);
  if (st.size > MAX_SPEC_BYTES) throw new PipeError('bad_request', `${SPEC_FILE} is larger than ${MAX_SPEC_BYTES} bytes`);
  return { text: fs.readFileSync(file, 'utf8') };
}
