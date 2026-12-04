import { describe, it, expect } from 'vitest';
import { IDE_NAMES, parseIde, resolveDefaultIde } from '../src/ide';
import { SETTINGS } from '../src/config-command';

describe('resolveDefaultIde', () => {
  it('falls back to IntelliJ when the config names no IDE', () => {
    expect(resolveDefaultIde({})).toBe('intellij');
  });

  it.each(['vscode', 'rider', 'intellij', 'webstorm', 'cli'])('uses the configured %s', (ide) => {
    expect(resolveDefaultIde({ defaultIde: ide })).toBe(ide);
  });

  it('ignores an unknown hand-edited value instead of failing huddle start', () => {
    expect(resolveDefaultIde({ defaultIde: 'emacs' })).toBe('intellij');
    expect(resolveDefaultIde({ defaultIde: 42 as unknown as string })).toBe('intellij');
  });
});

describe('parseIde', () => {
  it.each([
    ['IntelliJ', 'intellij'],
    ['idea', 'intellij'],
    ['VS Code', 'vscode'],
    ['code', 'vscode'],
    ['ws', 'webstorm'],
    ['Rider', 'rider'],
    ['CLI', 'cli'],
    ['terminal', 'cli'],
    ['shell', 'cli'],
  ])('maps %s to %s', (input, expected) => {
    expect(parseIde(input)).toBe(expected);
  });

  it.each(IDE_NAMES)('accepts every listed IDE by its own name: %s', (ide) => {
    expect(parseIde(ide)).toBe(ide);
  });

  it('rejects an unknown IDE with the valid choices', () => {
    expect(() => parseIde('emacs')).toThrow(/vscode, rider, intellij, webstorm/);
  });
});

describe('huddle config default-ide', () => {
  const def = SETTINGS['default-ide'];

  it('stores the canonical name, so the gateway can read it', () => {
    expect(def.field).toBe('defaultIde');
    expect(def.parse('VS Code')).toBe('vscode');
  });

  it('shows the effective value, built-in default included', () => {
    expect(def.get({})).toBe('intellij');
    expect(def.get({ defaultIde: 'rider' })).toBe('rider');
  });
});
