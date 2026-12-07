import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { projectFile, parseBlame, MAX_PROJECT_FILE_BYTES } from '../src/pipe/project-file';

// project.file reads huddle.json from a project folder, plus who changed which line (git).
describe('project.file', () => {
  function tmp() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'huddle-projfile-')));
    const home = path.join(root, '.huddle');
    const proj = path.join(root, 'proj');
    fs.mkdirSync(home); fs.mkdirSync(proj);
    return { home, proj, done: () => fs.rmSync(root, { recursive: true, force: true }) };
  }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Pieter', '-c', 'user.email=p@x', ...args], { cwd, stdio: 'pipe' });

  it('returns null without a huddle.json, and no git info outside a repo', async () => {
    const t = tmp();
    try {
      expect(await projectFile({ cwd: t.proj }, t.home)).toEqual({ text: null });
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), '{}\n');
      expect(await projectFile({ cwd: t.proj }, t.home)).toEqual({ text: '{}\n', git: null });
    } finally { t.done(); }
  });

  it('refuses a huge file and a folder in ~/.huddle', async () => {
    const t = tmp();
    try {
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), 'x'.repeat(MAX_PROJECT_FILE_BYTES + 1));
      // The folder is fine, the file is not: bad_file, which the gateway shows as an error in the file.
      await expect(projectFile({ cwd: t.proj }, t.home)).rejects.toMatchObject({ code: 'bad_file', message: expect.stringMatching(/larger than/) });
      fs.rmSync(path.join(t.proj, 'huddle.json'));
      fs.mkdirSync(path.join(t.proj, 'huddle.json'));
      await expect(projectFile({ cwd: t.proj }, t.home)).rejects.toMatchObject({ code: 'bad_file' });
      await expect(projectFile({ cwd: path.join(t.proj, 'nope') }, t.home)).rejects.toMatchObject({ code: 'bad_request' });
      await expect(projectFile({ cwd: t.home }, t.home)).rejects.toThrow(/Huddle's own folder/);
    } finally { t.done(); }
  });

  it('names the commit of each line, and null for lines not committed yet', async () => {
    const t = tmp();
    try {
      git(t.proj, 'init', '-q');
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), 'a\nb\n');
      git(t.proj, 'add', 'huddle.json');
      git(t.proj, 'commit', '-q', '-m', 'allow npm');
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), 'a\nc\n');
      const r = await projectFile({ cwd: t.proj }, t.home);
      const sha = r.git!.last!.sha;
      expect(r.git!.last).toMatchObject({ author: 'Pieter', summary: 'allow npm' });
      expect(r.git!.lines).toEqual([sha, null]);
      expect(r.git!.commits[sha]).toMatchObject({ author: 'Pieter', summary: 'allow npm' });
    } finally { t.done(); }
  });

  it('treats a file that was never committed as not committed yet', async () => {
    const t = tmp();
    try {
      git(t.proj, 'init', '-q');
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), 'a\nb\n');
      const r = await projectFile({ cwd: t.proj }, t.home);
      expect(r.git).toEqual({ lines: [null, null], commits: {}, last: null, dirty: true });
    } finally { t.done(); }
  });

  it('ignores line endings, so a Windows checkout of an LF file is not "not committed"', async () => {
    const t = tmp();
    try {
      git(t.proj, 'init', '-q');
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), 'a\nb\n');
      git(t.proj, 'add', 'huddle.json');
      git(t.proj, 'commit', '-q', '-m', 'first');
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), 'a\r\nx\r\nb\r\n');
      const r = await projectFile({ cwd: t.proj }, t.home);
      const sha = r.git!.last!.sha;
      expect(r.git!.lines).toEqual([sha, null, sha]);
      expect(r.git!.dirty).toBe(true);
      // Only the line endings differ: the same as committed.
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), 'a\r\nb\r\n');
      expect((await projectFile({ cwd: t.proj }, t.home)).git!.dirty).toBe(false);
    } finally { t.done(); }
  });

  // A removed line leaves no trace in `lines` (every line left is committed), so only
  // `dirty` tells the gateway that a removal isn't committed yet.
  it('knows the file is dirty when lines were only removed', async () => {
    const t = tmp();
    try {
      git(t.proj, 'init', '-q');
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), 'a\nb\nc\n');
      git(t.proj, 'add', 'huddle.json');
      git(t.proj, 'commit', '-q', '-m', 'first');
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), 'a\nc\n');
      const r = await projectFile({ cwd: t.proj }, t.home);
      expect(r.git!.lines).toEqual([r.git!.last!.sha, r.git!.last!.sha]);
      expect(r.git!.dirty).toBe(true);
    } finally { t.done(); }
  });

  // A devcontainer can write into a folder that wasn't a repo (it's mounted as is), so
  // it can plant a .git/config there: git on the host must not run anything from it.
  it('runs nothing from the repo config: no filters, textconv or fsmonitor', async () => {
    const t = tmp();
    try {
      git(t.proj, 'init', '-q');
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), 'a\n');
      git(t.proj, 'add', 'huddle.json');
      git(t.proj, 'commit', '-q', '-m', 'first');
      fs.writeFileSync(path.join(t.proj, '.gitattributes'), 'huddle.json filter=evil diff=evil\n');
      git(t.proj, 'config', 'filter.evil.clean', 'touch pwned-clean; cat');
      git(t.proj, 'config', 'diff.evil.textconv', 'touch pwned-textconv; cat');
      git(t.proj, 'config', 'core.fsmonitor', 'touch pwned-fsmonitor');
      fs.writeFileSync(path.join(t.proj, 'huddle.json'), 'a\nb\n');
      const r = await projectFile({ cwd: t.proj }, t.home);
      expect(fs.readdirSync(t.proj).filter((f) => f.startsWith('pwned'))).toEqual([]);
      expect(r.git!.lines).toEqual([r.git!.last!.sha, null]);
    } finally { t.done(); }
  });

  it('parses porcelain blame', () => {
    const sha = 'a'.repeat(40);
    const zero = '0'.repeat(40);
    const out = [
      `${sha} 1 1 1`, 'author An', 'author-time 100', 'summary first', '\tx',
      `${zero} 2 2 1`, 'author Not Committed Yet', 'author-time 200', 'summary Version of huddle.json', '\ty',
      `${sha} 3 3`, '\tz',
    ].join('\n');
    expect(parseBlame(out)).toEqual({
      lines: [sha, null, sha],
      commits: { [sha]: { sha, author: 'An', time: 100, summary: 'first' } },
      text: ['x', 'y', 'z'],
    });
  });
});
