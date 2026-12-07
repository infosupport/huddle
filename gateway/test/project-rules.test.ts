import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import Fastify from 'fastify';

// The project file's rules end to end on the in-memory DB, with a fake host pipe
// standing in for the host agent's `project.file` op.
let sqliteAvailable = true;
try {
  const mod = await import('better-sqlite3');
  new mod.default(':memory:').close();
} catch (e) {
  sqliteAvailable = false;
  console.warn(`[project-rules.test] SKIPPED — better-sqlite3 not usable: ${(e as Error).message}`);
}

let dbMod: typeof import('../src/db');
let pr: typeof import('../src/project-rules');
let HostPipeError: typeof import('../src/host-pipe').HostPipeError;

const C = 'dc-shop';
const DIR = '/home/u/shop';
let text: string | null;
const pipe = {
  call: async (op: string, args: any): Promise<any> => {
    expect([op, args.cwd]).toEqual(['project.file', DIR]);
    return { text, git: null };
  },
} as any;
const setFile = (rules: unknown[]) => { text = JSON.stringify({ version: 1, firewall: { rules } }); };
const rule = (domain: string, path: string | null = null) =>
  dbMod.db.prepare(`SELECT status, source, path_mode FROM rules WHERE domain = ? AND container_id = ? AND COALESCE(path_pattern, '') = ?`)
    .get(domain, C, path ?? '') as { status: string; source: string; path_mode: number } | undefined;
const check = async () => (await pr.checkProjectRules(C, [DIR], pipe))[0];
const decide = async (decisions: Record<string, string>) => {
  const f = await check();
  return pr.decideProjectRules(C, [{ folder: DIR, hash: f.hash, decisions }], pipe);
};

beforeAll(async () => {
  if (!sqliteAvailable) return;
  dbMod = await import('../src/db');
  pr = await import('../src/project-rules');
  HostPipeError = (await import('../src/host-pipe')).HostPipeError;
  dbMod.initDb();
});

beforeEach(() => {
  if (!sqliteAvailable) return;
  dbMod.db.exec('DELETE FROM rules; DELETE FROM project_rule_decisions;');
});

describe.runIf(sqliteAvailable)('project rules', () => {
  it('applies only what was chosen; the rest waits', async () => {
    setFile([{ host: 'a.com', action: 'allow' }, { host: 'b.com', action: 'allow', paths: ['/x'] }, { host: 'c.com', action: 'deny' }]);
    expect((await check()).pending.map((c) => c.id)).toEqual(['add:a.com:allow', 'add:b.com:path-only', 'add:b.com/x:allow', 'add:c.com:deny']);
    expect(await decide({ 'add:a.com:allow': 'apply', 'add:b.com:path-only': 'apply', 'add:b.com/x:allow': 'apply', 'add:c.com:deny': 'decline' }))
      .toEqual({ applied: 3, declined: 1, later: 0 });
    expect(rule('a.com')).toMatchObject({ status: 'allow', source: 'project-file' });
    expect(rule('b.com', '/x')).toMatchObject({ status: 'allow' });
    expect(rule('b.com')).toMatchObject({ path_mode: 1 });
    expect(rule('c.com')).toBeUndefined();
    const after = await check();
    expect(after.pending).toEqual([]);
    expect(after.declined.map((c) => c.id)).toEqual(['add:c.com:deny']);
    expect(after.applied.map((d) => d.item_key).sort()).toEqual(['a.com', 'b.com', 'b.com/x']);
    // A declined rule can still be applied later on.
    expect(await decide({ 'add:c.com:deny': 'apply' })).toMatchObject({ applied: 1 });
    expect(rule('c.com')).toMatchObject({ status: 'deny' });
  });

  it('offers removing what the file dropped, and does it on Apply', async () => {
    setFile([{ host: 'a.com', action: 'allow' }]);
    await decide({ 'add:a.com:allow': 'apply' });
    setFile([]);
    expect((await check()).pending.map((c) => c.id)).toEqual(['remove:a.com:allow']);
    await decide({ 'remove:a.com:allow': 'apply' });
    expect(rule('a.com')).toBeUndefined();
    expect((await check()).pending).toEqual([]);
  });

  it('offers a rule again when the file brings it back after its removal, or the user deleted it', async () => {
    setFile([{ host: 'a.com', action: 'allow' }]);
    await decide({ 'add:a.com:allow': 'apply' });
    setFile([]);
    await decide({ 'remove:a.com:allow': 'apply' });
    setFile([{ host: 'a.com', action: 'allow' }]);
    expect((await check()).pending.map((c) => [c.id, c.label])).toEqual([['add:a.com:allow', 'new']]);
    await decide({ 'add:a.com:allow': 'apply' });
    dbMod.db.prepare(`DELETE FROM rules WHERE domain = 'a.com'`).run();
    const f = await check();
    expect(f.pending.map((c) => c.id)).toEqual(['add:a.com:allow']);
    expect(f.applied).toEqual([]);
  });

  it('keeps decisions on paths with capitals', async () => {
    setFile([{ host: 'a.com', action: 'allow', paths: ['/Repos/Org', '/repos/org'] }]);
    await decide({ 'add:a.com:path-only': 'apply', 'add:a.com/Repos/Org:allow': 'decline' });
    const f = await check();
    expect(f.pending.map((c) => c.id)).toEqual(['add:a.com/repos/org:allow']);
    expect(f.declined.map((c) => c.id)).toEqual(['add:a.com/Repos/Org:allow']);
  });

  it("applies a path only with its host's path mode, and never changes the host's rule by itself", async () => {
    dbMod.db.prepare(`INSERT INTO rules (domain, container_id, status) VALUES ('a.com', ?, 'deny')`).run(C);
    setFile([{ host: 'a.com', action: 'allow', paths: ['/x'] }]);
    const f = await check();
    expect(f.pending.map((c) => [c.id, c.needs, c.risky])).toEqual([
      ['change:a.com:path-only', undefined, 'deny → allow'],
      ['add:a.com/x:allow', 'change:a.com:path-only', undefined],
    ]);
    await expect(decide({ 'change:a.com:path-only': 'decline', 'add:a.com/x:allow': 'apply' }))
      .rejects.toMatchObject({ status: 400, message: expect.stringMatching(/needs/) });
    expect(rule('a.com')).toMatchObject({ status: 'deny', path_mode: 0 });
  });

  it("a path of a host a group manages is managed too", async () => {
    dbMod.db.prepare(`INSERT INTO rules (domain, container_id, status, group_id) VALUES ('a.com', ?, 'deny', 7)`).run(C);
    setFile([{ host: 'a.com', action: 'allow', paths: ['/x'] }]);
    const f = await check();
    expect(f.pending).toEqual([]);
    expect(f.managed.map((c) => c.id)).toEqual(['change:a.com:path-only', 'add:a.com/x:allow']);
  });

  it("removing a path-only host takes the file's path rules with it", async () => {
    setFile([{ host: 'a.com', action: 'allow', paths: ['/x'] }]);
    await decide({ 'add:a.com:path-only': 'apply', 'add:a.com/x:allow': 'apply' });
    setFile([]);
    await decide({ 'remove:a.com:path-only': 'apply' });
    expect(rule('a.com')).toBeUndefined();
    expect(rule('a.com', '/x')).toBeUndefined();
  });

  it('two files that agree can both be applied; that disagree, only one', async () => {
    const texts: Record<string, string> = {};
    const two = { call: async (_op: string, args: any) => ({ text: texts[args.cwd], git: null }) } as any;
    const both = async (decisions: Record<string, string>[]) => {
      const files = await pr.checkProjectRules(C, ['/a', '/b'], two);
      return pr.decideProjectRules(C, files.map((f, i) => ({ folder: f.folder, hash: f.hash!, decisions: decisions[i] as any })), two);
    };
    texts['/a'] = texts['/b'] = JSON.stringify({ version: 1, firewall: { rules: [{ host: 'a.com', action: 'allow' }] } });
    expect(await both([{ 'add:a.com:allow': 'apply' }, { 'add:a.com:allow': 'apply' }])).toMatchObject({ applied: 2 });
    texts['/b'] = JSON.stringify({ version: 1, firewall: { rules: [{ host: 'z.com', action: 'deny' }] } });
    texts['/a'] = JSON.stringify({ version: 1, firewall: { rules: [{ host: 'z.com', action: 'allow' }] } });
    await expect(both([{ 'add:z.com:allow': 'apply' }, { 'add:z.com:deny': 'apply' }])).rejects.toMatchObject({ status: 400, code: 'conflict' });
  });

  it('says so when the agent is gone at decide time, instead of "changed"', async () => {
    setFile([{ host: 'a.com', action: 'allow' }]);
    const { hash } = await check();
    const offline = { call: async () => { throw new HostPipeError('host_pipe_offline', 'agent offline'); } } as any;
    await expect(pr.decideProjectRules(C, [{ folder: DIR, hash: hash!, decisions: {} }], offline)).rejects.toMatchObject({ status: 503, code: 'unavailable' });
  });

  it('refuses a folder listed twice', async () => {
    setFile([]);
    await expect(pr.checkProjectRules(C, [DIR, DIR], pipe)).rejects.toMatchObject({ status: 400 });
    const { hash } = await check();
    await expect(pr.decideProjectRules(C, [{ folder: DIR, hash: hash! }, { folder: DIR, hash: hash! }], pipe)).rejects.toMatchObject({ status: 400 });
  });

  it('keeps decisions only on rules still in the file or the container', async () => {
    dbMod.db.prepare(`INSERT INTO rules (domain, container_id, status) VALUES ('mine.com', ?, 'allow')`).run(C);
    setFile([{ host: 'a.com', action: 'allow' }]);
    await decide({});
    const keys = () => (dbMod.db.prepare(`SELECT item_key FROM project_rule_decisions ORDER BY item_key`).all() as { item_key: string }[]).map((r) => r.item_key);
    expect(keys()).toEqual(['a.com', 'mine.com']); // both Later
    dbMod.db.prepare(`DELETE FROM rules WHERE domain = 'mine.com'`).run();
    setFile([]);
    await decide({});
    expect(keys()).toEqual([]);
  });

  it('a reply without file text is "unavailable", not a crash', async () => {
    const odd = { call: async () => ({}) } as any;
    expect((await pr.checkProjectRules(C, [DIR], odd))[0]).toMatchObject({ status: 'unavailable' });
  });

  it('changes a rule the user had', async () => {
    dbMod.db.prepare(`INSERT INTO rules (domain, container_id, status) VALUES ('a.com', ?, 'deny')`).run(C);
    setFile([{ host: 'a.com', action: 'allow', tlsInspection: false }]);
    await decide({ 'change:a.com:allow,no-tls': 'apply' });
    expect(rule('a.com')).toMatchObject({ status: 'allow', source: 'project-file' });
  });

  it('refuses a decision on a file that changed since the check', async () => {
    setFile([{ host: 'a.com', action: 'allow' }]);
    const { hash } = await check();
    setFile([{ host: 'a.com', action: 'deny' }]);
    await expect(pr.decideProjectRules(C, [{ folder: DIR, hash: hash!, decisions: {} }], pipe)).rejects.toMatchObject({ status: 409, code: 'file_changed' });
  });

  it('reports a bad file and a missing agent without failing', async () => {
    text = '{ "version": 1, "firewall": { "rules": [ { "host": "a.com" } ] } }';
    expect(await check()).toMatchObject({ status: 'invalid', error: expect.stringMatching(/action/), pending: [] });
    const offline = { call: async () => { throw new HostPipeError('unknown_op'); } } as any;
    expect((await pr.checkProjectRules(C, [DIR], offline))[0]).toMatchObject({ status: 'unavailable', error: expect.stringMatching(/update/) });
  });

  it('shows a file that is too large or not a regular file as an error in the file, and offers no removals for it', async () => {
    dbMod.db.prepare(`INSERT INTO rules (domain, container_id, status, source) VALUES ('old.com', ?, 'allow', 'project-file')`).run(C);
    const tooLarge = { call: async () => { throw new HostPipeError('bad_file', 'huddle.json is larger than 65536 bytes'); } } as any;
    expect((await pr.checkProjectRules(C, [DIR], tooLarge))[0]).toMatchObject({ status: 'invalid', error: expect.stringMatching(/larger than/), pending: [] });
  });

  it('says when the file has edits after its last commit', async () => {
    setFile([]);
    const last = { sha: 'a'.repeat(40), author: 'Alice', time: 1, summary: 'rules' };
    const withGit = (git: unknown) => ({ call: async () => ({ text, git }) }) as any;
    expect((await pr.checkProjectRules(C, [DIR], withGit({ lines: [], commits: {}, last, dirty: true })))[0]).toMatchObject({ lastCommit: last, uncommitted: true });
    expect((await pr.checkProjectRules(C, [DIR], withGit({ lines: [], commits: {}, last, dirty: false })))[0]).toMatchObject({ uncommitted: false });
    expect((await check()).uncommitted).toBe(false); // no git
  });

  it('puts the rules and decisions back as they were when a start fails', async () => {
    dbMod.db.prepare(`INSERT INTO rules (domain, container_id, status) VALUES ('mine.com', ?, 'deny')`).run(C);
    setFile([{ host: 'a.com', action: 'allow' }, { host: 'b.com', action: 'allow', paths: ['/x'] }]);
    await decide({}); // both Later
    const state = () => [
      dbMod.db.prepare(`SELECT * FROM rules WHERE container_id = ? ORDER BY id`).all(C),
      dbMod.db.prepare(`SELECT * FROM project_rule_decisions WHERE container_name = ? ORDER BY item_key`).all(C),
    ];
    const before = state();
    const undo = pr.snapshotProjectRules(C);
    await decide({ 'add:a.com:allow': 'apply', 'add:b.com:path-only': 'apply', 'add:b.com/x:allow': 'apply', 'remove:mine.com:deny': 'apply' });
    expect(rule('a.com')).toBeDefined();
    expect(rule('mine.com')).toBeUndefined();
    undo();
    expect(state()).toEqual(before);
    expect((dbMod.db.prepare(`SELECT action FROM audit_log ORDER BY id DESC LIMIT 1`).get() as { action: string }).action).toBe('project-rules:rollback');
  });

  it('validates input over HTTP', async () => {
    const app = Fastify();
    pr.registerProjectRulesRoutes(app, pipe);
    const res = await app.inject({ method: 'POST', url: '/api/project-rules/check', payload: { container: '../x', folders: [DIR] } });
    expect(res.statusCode).toBe(400);
    const bad = await app.inject({ method: 'POST', url: '/api/project-rules/check', payload: { container: C, folders: ['relative'] } });
    expect(bad.statusCode).toBe(400);
    setFile([]);
    const ok = await app.inject({ method: 'POST', url: '/api/project-rules/check', payload: { container: C, folders: [DIR] } });
    expect(ok.json().files[0]).toMatchObject({ folder: DIR, status: 'ok', pending: [] });
  });
});
