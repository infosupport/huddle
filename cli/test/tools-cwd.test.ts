import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toolRun, resolveTool, checkToolCwd } from '../src/pipe/tools';

// tool.run's optional cwd exists for Firebrick (`fbk start` picks the sandbox
// from the folder it runs in). /bin/pwd stands in for fbk.
const isPosix = process.platform !== 'win32';

describe.runIf(isPosix)('tool.run cwd', () => {
  const saved = process.env.HUDDLE_FBK_BIN;
  afterEach(() => {
    if (saved === undefined) delete process.env.HUDDLE_FBK_BIN;
    else process.env.HUDDLE_FBK_BIN = saved;
  });

  it('fbk is allowlisted and resolves through HUDDLE_FBK_BIN', () => {
    process.env.HUDDLE_FBK_BIN = '/bin/pwd';
    expect(resolveTool('fbk')).toEqual({ path: '/bin/pwd' });
  });

  it('runs the tool in the given folder', async () => {
    process.env.HUDDLE_FBK_BIN = '/bin/pwd';
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huddle-cwd-')));
    try {
      const r = await toolRun({ tool: 'fbk', args: [], cwd: dir });
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a relative, empty or missing folder', async () => {
    process.env.HUDDLE_FBK_BIN = '/bin/pwd';
    for (const cwd of ['relative/dir', '', 42, path.join(os.tmpdir(), 'huddle-does-not-exist-xyz')]) {
      await expect(toolRun({ tool: 'fbk', args: [], cwd })).rejects.toMatchObject({ code: 'bad_request' });
    }
  });

  it('refuses a file as cwd', async () => {
    process.env.HUDDLE_FBK_BIN = '/bin/pwd';
    await expect(toolRun({ tool: 'fbk', args: [], cwd: '/bin/pwd' })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it("refuses Huddle's own folder, also through a link", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huddle-home-')));
    try {
      const home = path.join(root, '.huddle');
      fs.mkdirSync(path.join(home, 'pipe'), { recursive: true });
      fs.mkdirSync(path.join(root, 'project'));
      fs.symlinkSync(home, path.join(root, 'project', 'sneaky'));
      expect(() => checkToolCwd(home, home)).toThrow(/Huddle's own folder/);
      expect(() => checkToolCwd(path.join(home, 'pipe'), home)).toThrow(/Huddle's own folder/);
      expect(() => checkToolCwd(path.join(root, 'project', 'sneaky'), home)).toThrow(/Huddle's own folder/);
      expect(checkToolCwd(path.join(root, 'project'), home)).toBe(path.join(root, 'project'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

