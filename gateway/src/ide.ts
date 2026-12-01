// The IDEs a devcontainer can be started with. The single list for the gateway:
// container creation (docker.ts) and the API derive from it. Keep this module
// free of imports, so any module can use it without creating an import cycle.

// Same order as the CLI and the portal: the most widely used IDE first.
export const IDE_NAMES = ['vscode', 'rider', 'intellij', 'webstorm'] as const;
export type IdeName = typeof IDE_NAMES[number];

export function isIdeName(value: unknown): value is IdeName {
  return typeof value === 'string' && (IDE_NAMES as readonly string[]).includes(value);
}
