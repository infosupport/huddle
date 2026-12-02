// The IDEs a devcontainer can be started with. The single list for the gateway:
// container creation (docker.ts), the API and the default-IDE setting
// (host-config.ts) all derive from it. Keep this module free of imports, so any
// module can use it without creating an import cycle.

// Same order as the CLI and the portal: the most widely used IDE first. `cli` is
// no IDE: the container gets no IDE backend and you work in a terminal inside it.
export const IDE_NAMES = ['vscode', 'rider', 'intellij', 'webstorm', 'cli'] as const;
export type IdeName = typeof IDE_NAMES[number];

/** What a new devcontainer gets when neither the request nor the config names an IDE. */
export const BUILTIN_DEFAULT_IDE: IdeName = 'intellij';

export function isIdeName(value: unknown): value is IdeName {
  return typeof value === 'string' && (IDE_NAMES as readonly string[]).includes(value);
}

/** What POST /api/settings accepts as defaultIde: a known IDE, or '' to clear it. */
export function isDefaultIdeInput(value: unknown): value is IdeName | '' {
  return value === '' || isIdeName(value);
}
