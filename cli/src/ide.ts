import type { HuddleConfig } from './config';

/**
 * Every IDE the CLI knows (start, config, image builds); IdeName is derived from
 * it. The order matters: `huddle images build` builds them in this order, so the
 * most widely used IDE comes first and is ready soonest. `cli` is no IDE: the
 * container gets no IDE backend and you work in a terminal inside it.
 */
export const IDE_NAMES = ['vscode', 'rider', 'intellij', 'webstorm', 'cli'] as const;
export type IdeName = typeof IDE_NAMES[number];

/** What a devcontainer gets when neither --ide nor the config names an IDE. */
export const BUILTIN_DEFAULT_IDE: IdeName = 'intellij';

const IDE_ALIASES: Record<string, IdeName> = { code: 'vscode', idea: 'intellij', intelij: 'intellij', ws: 'webstorm', terminal: 'cli', shell: 'cli' };

/** Accepts every name in IDE_NAMES plus a few forgiving aliases (code, idea, ws, terminal), in any case. */
export function parseIde(value: string): IdeName {
  const normalized = value.toLowerCase().replace(/[ _-]+/g, '');
  if ((IDE_NAMES as readonly string[]).includes(normalized)) return normalized as IdeName;
  if (Object.hasOwn(IDE_ALIASES, normalized)) return IDE_ALIASES[normalized] as IdeName;
  throw new Error(`Unknown IDE: ${value}. Choose from ${IDE_NAMES.join(', ')}.`);
}

/**
 * The default IDE from ~/.huddle/config.json — the same key the portal's
 * Settings page writes. The file is hand-editable, so anything that is not a
 * known IDE falls back to the built-in default instead of failing `huddle start`.
 */
export function resolveDefaultIde(cfg: HuddleConfig): IdeName {
  const v = cfg.defaultIde;
  return typeof v === 'string' && (IDE_NAMES as readonly string[]).includes(v) ? (v as IdeName) : BUILTIN_DEFAULT_IDE;
}
