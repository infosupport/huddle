import { HuddleConfig, configPath, readConfig, updateConfig } from './config';
import { BUILTIN_DEFAULT_IDE, IDE_NAMES, parseIde, resolveDefaultIde } from './ide';
import { bold, dim, green } from './utils';

// `huddle config` edits the user-level settings in ~/.huddle/config.json — the
// same file the portal's Settings page writes. The gateway reads these keys when
// it creates a devcontainer, so a change applies without `huddle restart`.

interface SettingDef {
  /** The key in config.json. */
  field: keyof HuddleConfig;
  description: string;
  /** Effective value, including the built-in default when the key is absent. */
  get(cfg: HuddleConfig): string;
  /** Validates and normalises user input; throws with a helpful message. */
  parse(value: string): string;
}

export const SETTINGS: Record<string, SettingDef> = {
  'default-ide': {
    field: 'defaultIde',
    description: `IDE for new devcontainers when none is chosen (${IDE_NAMES.join('|')}; default ${BUILTIN_DEFAULT_IDE})`,
    get: (cfg) => resolveDefaultIde(cfg),
    parse: (value) => parseIde(value),
  },
};

export interface ConfigOptions {
  action?: string;
  key?: string;
  value?: string;
}

function lookup(key: string | undefined): SettingDef {
  if (!key) throw new Error(`Missing setting name. Known settings: ${Object.keys(SETTINGS).join(', ')}`);
  const def = Object.hasOwn(SETTINGS, key) ? SETTINGS[key] : undefined;
  if (!def) throw new Error(`Unknown setting: ${key}. Known settings: ${Object.keys(SETTINGS).join(', ')}`);
  return def;
}

export function runConfig(opts: ConfigOptions): void {
  const action = opts.action ?? 'list';
  if (action === 'list') {
    const cfg = readConfig();
    for (const [key, def] of Object.entries(SETTINGS)) {
      const raw = cfg[def.field];
      const value = def.get(cfg);
      const note = raw === undefined ? ' (default)' : raw !== value ? ` (default; ignoring invalid value ${JSON.stringify(raw)})` : '';
      console.log(`${bold(key)} = ${value}${dim(note)}`);
      console.log(dim(`  ${def.description}`));
    }
    console.log(dim(`Stored in ${configPath()}`));
  } else if (action === 'get') {
    console.log(lookup(opts.key).get(readConfig()));
  } else if (action === 'set') {
    const def = lookup(opts.key);
    if (opts.value === undefined || opts.value === '') {
      throw new Error(`Usage: huddle config set ${opts.key} <value>`);
    }
    const value = def.parse(opts.value);
    updateConfig({ [def.field]: value });
    console.log(green(`✓ ${opts.key} = ${value}`) + dim(' (applies to the next devcontainer you start)'));
  } else if (action === 'unset') {
    const def = lookup(opts.key);
    const cfg = updateConfig({ [def.field]: undefined });
    console.log(green(`✓ ${opts.key} reset to the default (${def.get(cfg)})`));
  } else {
    throw new Error(`Unknown config subcommand: ${action}. Usage: huddle config <list|get <key>|set <key> <value>|unset <key>>`);
  }
}
