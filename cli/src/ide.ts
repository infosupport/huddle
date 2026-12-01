import type { HuddleConfig } from './config';

/**
 * Every IDE the CLI knows (start, config, image builds); IdeName is derived from
 * it. The order matters: `huddle images build` builds them in this order, so the
 * most widely used IDE comes first and is ready soonest.
 */
export const IDE_NAMES = ['vscode', 'rider', 'intellij', 'webstorm'] as const;
export type IdeName = typeof IDE_NAMES[number];

/** What a devcontainer gets when neither --ide nor the config names an IDE. */
export const BUILTIN_DEFAULT_IDE: IdeName = 'intellij';

/** Accepts the canonical names plus a few forgiving aliases (idea, code, ws). */
export function parseIde(value: string): IdeName {
  const normalized = value.toLowerCase().replace(/[ _-]+/g, '');
  if (normalized === 'rider') return 'rider';
  if (normalized === 'vscode' || normalized === 'code') return 'vscode';
  if (normalized === 'webstorm' || normalized === 'ws') return 'webstorm';
  if (normalized === 'intellij' || normalized === 'intelij' || normalized === 'idea') return 'intellij';
  throw new Error(`Unknown IDE: ${value}. Choose ${IDE_NAMES.join(', ')}.`);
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
