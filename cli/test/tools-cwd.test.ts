import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toolRun, resolveTool, checkToolCwd } from '../src/pipe/tools';

// tool.run's optional cwd exists for Firebrick (`fbk start` picks the sandbox
// from the folder it runs in). Node itself stands in for fbk, so this runs the
// same on Linux, macOS and Windows: `node -e "console.log(process.cwd())"`.
const PRINT_CWD = ['-e', 'console.log(process.cwd())'];
const same = (a: string, b: string) =>
  process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

describe('tool.run cwd', () => {
  const saved = process.env.HUDDLE_FBK_BIN;
  afterEach(() => {
    if (saved === undefined) delete process.env.HUDDLE_FBK_BIN;
    else process.env.HUDDLE_FBK_BIN = saved;
  });

  it('fbk is allowlisted and resolves through HUDDLE_FBK_BIN', () => {
    process.env.HUDDLE_FBK_BIN = process.execPath;
    const r = resolveTool('fbk');
    expect('path' in r && same(r.path, process.execPath)).toBe(true);
  });

  it('runs the tool in the given folder', async () => {
    process.env.HUDDLE_FBK_BIN = process.execPath;
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huddle-cwd-')));
    try {
      const r = await toolRun({ tool: 'fbk', args: PRINT_CWD, cwd: dir });
      expect(r.code).toBe(0);
      expect(same(fs.realpathSync(r.stdout.trim()), dir)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a relative, empty or missing folder, and a file', async () => {
    process.env.HUDDLE_FBK_BIN = process.execPath;
    for (const cwd of ['relative/dir', '', 42, path.join(os.tmpdir(), 'huddle-does-not-exist-xyz'), process.execPath]) {
      await expect(toolRun({ tool: 'fbk', args: PRINT_CWD, cwd })).rejects.toMatchObject({ code: 'bad_request' });
    }
  });

  it("refuses Huddle's own folder and everything in it", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huddle-home-')));
    try {
      const home = path.join(root, '.huddle');
      fs.mkdirSync(path.join(home, 'pipe'), { recursive: true });
      fs.mkdirSync(path.join(root, 'project'));
      expect(() => checkToolCwd(home, home)).toThrow(/Huddle's own folder/);
      expect(() => checkToolCwd(path.join(home, 'pipe'), home)).toThrow(/Huddle's own folder/);
      // Windows paths are case-insensitive: another spelling is the same folder.
      if (process.platform === 'win32') expect(() => checkToolCwd(path.join(home, 'PIPE'), home)).toThrow(/Huddle's own folder/);
      expect(same(checkToolCwd(path.join(root, 'project'), home), path.join(root, 'project'))).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // Creating symlinks on Windows needs a privilege the runner may not have.
  it.runIf(process.platform !== 'win32')("refuses a link into Huddle's own folder", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huddle-link-')));
    try {
      const home = path.join(root, '.huddle');
      fs.mkdirSync(home);
      fs.mkdirSync(path.join(root, 'project'));
      fs.symlinkSync(home, path.join(root, 'project', 'sneaky'));
      expect(() => checkToolCwd(path.join(root, 'project', 'sneaky'), home)).toThrow(/Huddle's own folder/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
