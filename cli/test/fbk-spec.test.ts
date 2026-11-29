import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fbkSpec, MAX_SPEC_BYTES } from '../src/pipe/fbk-spec';

// fbk.spec reads one file, .firebrick.yml, from a project folder (gateway: "fbk egress").
describe('fbk.spec', () => {
  function tmp() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huddle-fbkspec-')));
    const home = path.join(root, '.huddle');
    const proj = path.join(root, 'proj');
    fs.mkdirSync(home); fs.mkdirSync(proj);
    return { root, home, proj, done: () => fs.rmSync(root, { recursive: true, force: true }) };
  }

  it('returns the text, or null when there is none', () => {
    const t = tmp();
    try {
      expect(fbkSpec({ cwd: t.proj }, t.home)).toEqual({ text: null });
      fs.writeFileSync(path.join(t.proj, '.firebrick.yml'), 'name: proj\n');
      expect(fbkSpec({ cwd: t.proj }, t.home)).toEqual({ text: 'name: proj\n' });
    } finally { t.done(); }
  });

  it.runIf(process.platform !== 'win32')('refuses a .firebrick.yml that is a link', () => {
    const t = tmp();
    try {
      fs.writeFileSync(path.join(t.root, 'secret.txt'), 'x');
      fs.symlinkSync(path.join(t.root, 'secret.txt'), path.join(t.proj, '.firebrick.yml'));
      expect(() => fbkSpec({ cwd: t.proj }, t.home)).toThrow(/not a regular file/);
    } finally { t.done(); }
  });

  it('refuses a folder, a huge file and a folder in ~/.huddle', () => {
    const t = tmp();
    try {
      fs.mkdirSync(path.join(t.proj, '.firebrick.yml'));
      expect(() => fbkSpec({ cwd: t.proj }, t.home)).toThrow(/not a regular file/);
      fs.rmdirSync(path.join(t.proj, '.firebrick.yml'));
      fs.writeFileSync(path.join(t.proj, '.firebrick.yml'), 'x'.repeat(MAX_SPEC_BYTES + 1));
      expect(() => fbkSpec({ cwd: t.proj }, t.home)).toThrow(/larger than/);
      expect(() => fbkSpec({ cwd: t.home }, t.home)).toThrow(/Huddle's own folder/);
      expect(() => fbkSpec({ cwd: 'relative' }, t.home)).toThrow(/absolute/);
    } finally { t.done(); }
  });
});
