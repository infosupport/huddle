import { describe, it, expect } from 'vitest';
import { IDE_NAMES, isDefaultIdeInput } from '../src/ide';

// POST /api/settings uses isDefaultIdeInput to decide on a 400. Storing,
// clearing and reading the setting back is covered in host-config-settings.test.ts.
describe('isDefaultIdeInput', () => {
  it.each(IDE_NAMES)('accepts %s', (ide) => {
    expect(isDefaultIdeInput(ide)).toBe(true);
  });

  it("accepts '' to clear the setting", () => {
    expect(isDefaultIdeInput('')).toBe(true);
  });

  it.each([['emacs'], ['VSCode'], [null], [42], [['vscode']]])('rejects %j', (value) => {
    expect(isDefaultIdeInput(value)).toBe(false);
  });
});
