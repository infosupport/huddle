import { describe, it, expect, vi } from 'vitest';

// docker.ts imports db.ts for settings/folder mappings; mocking keeps the native
// better-sqlite3 binding out of this test (see dc-net-gateway.test.ts).
vi.mock('../src/db', () => ({
  getSetting: () => null,
  listFolderMappings: () => [],
}));

import { ideSetup, ideFromContainerLabels } from '../src/docker';
import { IDE_NAMES } from '../src/ide';

describe('ideSetup', () => {
  // A `cli` devcontainer must not get the JetBrains env, the RemoteDev volume or
  // the remote-dev-server launch: it has no IDE.
  it.each(['vscode', 'cli'] as const)('gives %s no JetBrains backend', (ide) => {
    expect(ideSetup(ide).jetbrains).toBe(false);
  });

  it.each(['intellij', 'rider', 'webstorm'] as const)('gives %s the JetBrains backend', (ide) => {
    expect(ideSetup(ide).jetbrains).toBe(true);
  });

  it('refuses an unknown IDE instead of quietly starting IntelliJ', () => {
    expect(() => ideSetup('emacs' as never)).toThrow(/Unknown IDE 'emacs'/);
  });

  // commitContainer falls back on the model label to tag a snapshot per IDE.
  it.each(IDE_NAMES)('writes a model label that reads back as %s', (ide) => {
    const model = JSON.stringify({ customizations: { jetbrains: { backend: ideSetup(ide).backend } } });
    expect(ideFromContainerLabels({ 'com.intellij.devcontainer.model': model })).toBe(ide);
  });
});
