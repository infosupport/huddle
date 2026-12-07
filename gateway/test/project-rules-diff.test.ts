import { describe, it, expect } from 'vitest';
import { parseProjectFile } from '../src/project-file';
import { diffProjectRules, type RuleRow, type Decision, type GitInfo } from '../src/project-rules-diff';

const C = 'dc-shop';
const items = (rules: unknown[]) => parseProjectFile(JSON.stringify({ version: 1, firewall: { rules } })).items;
const row = (domain: string, status: RuleRow['status'], more: Partial<RuleRow> = {}): RuleRow => ({
  domain, container_id: C, path_pattern: null, status, path_mode: 0, no_intercept: 0, group_id: null, group_name: null, source: 'manual', ...more,
});
const decision = (key: string, fingerprint: string, state: Decision['state'], more: Partial<Decision> = {}): Decision => ({
  folder: '/p', item_key: key, fingerprint, kind: 'add', state, decided_at: 100, commit: null,
  entry: items([{ host: key.split('/')[0], action: fingerprint as 'allow' | 'deny' }])[0], ...more,
});
const diff = (fileItems: ReturnType<typeof items>, rows: RuleRow[] = [], decisions: Decision[] = [], git: GitInfo | null = null) =>
  diffProjectRules(C, [{ folder: '/p', items: fileItems, git, firewall: true }], rows, decisions)[0];
const summary = (changes: { kind: string; item: { key: string }; label: string }[]) => changes.map((c) => `${c.kind} ${c.item.key} ${c.label}`);

describe('diffProjectRules', () => {
  it('first time: every rule is a new add; a pending request is resolved by it', () => {
    const d = diff(items([{ host: 'a.com', action: 'allow' }, { host: 'b.com', action: 'allow' }]), [row('b.com', 'requested')]);
    expect(summary(d.pending)).toEqual(['add a.com new', 'add b.com new']);
    expect(d.pending[1].note).toMatch(/pending request/);
  });

  it('shows nothing for a rule the container already has', () => {
    expect(diff(items([{ host: 'a.com', action: 'allow' }]), [row('a.com', 'allow')]).pending).toEqual([]);
  });

  it('a different setting is a change, deny → allow flagged', () => {
    const [c] = diff(items([{ host: 'a.com', action: 'allow' }]), [row('a.com', 'deny')]).pending;
    expect([c.kind, c.current, c.risky]).toEqual(['change', 'deny', 'deny → allow']);
  });

  it('flags wildcards and TLS inspection off, and notes an opposite global rule', () => {
    const d = diff(items([{ host: '*.a.com', action: 'allow' }, { host: 'b.com', action: 'allow', tlsInspection: false }]),
      [row('*.a.com', 'deny', { container_id: null })]);
    expect(d.pending.map((c) => c.risky)).toEqual(['wildcard host', 'TLS inspection off']);
    expect(d.pending[0].note).toMatch(/global rule blocks/);
  });

  it('declined stays away until that rule changes in the file', () => {
    const declined = decision('a.com', 'allow', 'declined');
    expect(diff(items([{ host: 'a.com', action: 'allow' }]), [], [declined]).declined).toHaveLength(1);
    expect(diff(items([{ host: 'a.com', action: 'allow' }]), [], [declined]).pending).toEqual([]);
    const d = diff(items([{ host: 'a.com', action: 'allow', tlsInspection: false }]), [], [declined]);
    expect(summary(d.pending)).toEqual(['add a.com declined-earlier']);
  });

  it('later stays pending, labelled with when', () => {
    const [c] = diff(items([{ host: 'a.com', action: 'allow' }]), [], [decision('a.com', 'allow', 'later')]).pending;
    expect([c.label, c.since]).toEqual(['waiting', 100]);
  });

  it('offers removing every rule of the container the file does not have, tagging the ones not from it', () => {
    const rows = [row('old.com', 'allow', { source: 'project-file' }), row('mine.com', 'deny'), row('asked.com', 'requested'), row('a.com', 'allow')];
    const d = diff(items([{ host: 'a.com', action: 'allow' }]), rows);
    expect(d.pending.map((c) => [c.id, c.notFromFile, c.risky])).toEqual([
      ['remove:old.com:allow', undefined, undefined],
      ['remove:mine.com:deny', true, 'removes a block'],
    ]);
    // Changed by the user since: still not in the file, so still offered, as it is now.
    expect(summary(diff([], [row('old.com', 'deny', { source: 'project-file' })]).pending)).toEqual(['remove old.com new']);
  });

  it('a removal remembers Later and Decline of that very rule, like any change', () => {
    const rows = [row('mine.com', 'allow')];
    const later = decision('mine.com', 'allow', 'later', { kind: 'remove' });
    expect(summary(diff([], rows, [later]).pending)).toEqual(['remove mine.com waiting']);
    const declined = decision('mine.com', 'allow', 'declined', { kind: 'remove' });
    expect(diff([], rows, [declined]).declined.map((c) => c.id)).toEqual(['remove:mine.com:allow']);
    // The user changed the rule since they declined removing it: asked again.
    expect(summary(diff([], [row('mine.com', 'deny')], [declined]).pending)).toEqual(['remove mine.com declined-earlier']);
  });

  it('offers no removals when no file has firewall.rules: such a file says nothing about them', () => {
    expect(diffProjectRules(C, [{ folder: '/p', items: [], git: null, firewall: false }], [row('mine.com', 'allow')], [])[0].pending).toEqual([]);
    // One file listing its rules is enough; the removal is shown with that file.
    const two = diffProjectRules(C, [{ folder: '/a', items: [], git: null, firewall: false }, { folder: '/b', items: [], git: null, firewall: true }],
      [row('mine.com', 'allow')], []);
    expect(two.map((d) => d.pending.map((c) => c.id))).toEqual([[], ['remove:mine.com:allow']]);
  });

  it('offers no removals while a file could not be read, and none of a group or the team folder', () => {
    expect(diffProjectRules(C, [{ folder: '/p', items: [], git: null, firewall: true }], [row('mine.com', 'allow')], [], false)[0].pending).toEqual([]);
    const d = diff([], [row('g.com', 'allow', { group_id: 1, group_name: 'G' })]);
    expect([d.pending, d.managed.map((c) => [c.id, c.managedBy])]).toEqual([[], [['remove:g.com:allow', 'group G']]]);
  });

  it('only a Decline hides a rule: an applied removal or an applied rule the container lost comes back', () => {
    const fileItems = items([{ host: 'a.com', action: 'allow' }]);
    expect(summary(diff(fileItems, [], [decision('a.com', 'allow', 'applied', { kind: 'remove' })]).pending)).toEqual(['add a.com new']);
    expect(summary(diff(fileItems, [], [decision('a.com', 'allow', 'declined', { kind: 'remove' })]).pending)).toEqual(['add a.com new']);
    const lost = diff(fileItems, [], [decision('a.com', 'allow', 'applied')]);
    expect(summary(lost.pending)).toEqual(['add a.com new']);
    expect(lost.applied).toEqual([]);
  });

  it('keeps the case of a path when it looks up a decision', () => {
    const fileItems = items([{ host: 'a.com', action: 'allow', paths: ['/Org'] }]);
    const d = diff(fileItems, [row('a.com', 'deny', { path_mode: 1 })], [decision('a.com/Org', 'allow', 'declined')]);
    expect(d.pending).toEqual([]);
    expect(d.declined.map((c) => c.item.key)).toEqual(['a.com/Org']);
  });

  it("a path needs its host's path-mode change, and is managed with a managed host", () => {
    const fileItems = items([{ host: 'a.com', action: 'allow', paths: ['/x'] }]);
    expect(diff(fileItems).pending.map((c) => c.needs)).toEqual([undefined, 'add:a.com:path-only']);
    expect(diff(fileItems, [row('a.com', 'deny', { path_mode: 1 })]).pending.map((c) => c.needs)).toEqual([undefined]);
    const managed = diff(fileItems, [row('a.com', 'deny', { group_id: 3, group_name: 'G' })]);
    expect(managed.managed.map((c) => [c.item.key, c.managedBy])).toEqual([['a.com', 'group G'], ['a.com/x', 'group G']]);
  });

  it('a rule from a group or the team folder is managed elsewhere', () => {
    const d = diff(items([{ host: 'a.com', action: 'allow' }, { host: 'b.com', action: 'allow' }]),
      [row('a.com', 'deny', { group_id: 3, group_name: 'OpenAI' }), row('b.com', 'deny', { source: 'startup-folder' })]);
    expect(d.pending).toEqual([]);
    expect(d.managed.map((c) => c.managedBy)).toEqual(['group OpenAI', 'the team rules folder']);
  });

  it('a path-only host matches a path-mode row whatever its status', () => {
    const fileItems = items([{ host: 'a.com', action: 'allow', paths: ['/x'] }]);
    const rows = [row('a.com', 'allow', { path_mode: 1 }), row('a.com', 'allow', { path_pattern: '/x' })];
    expect(diff(fileItems, rows).pending).toEqual([]);
  });

  it('marks two files that disagree on a rule', () => {
    const [a, b] = diffProjectRules(C, [
      { folder: '/a', items: items([{ host: 'x.com', action: 'allow' }]), git: null, firewall: true },
      { folder: '/b', items: items([{ host: 'x.com', action: 'deny' }]), git: null, firewall: true },
    ], [], []);
    expect([a.pending[0].conflict, b.pending[0].conflict]).toEqual(['/b', '/a']);
  });

  it('names the newest commit of the rule, or not committed yet', () => {
    const fileItems = items([{ host: 'a.com', action: 'allow' }]).map((i) => ({ ...i, lines: [1, 2] }));
    const sha1 = '1'.repeat(40);
    const sha2 = '2'.repeat(40);
    const git: GitInfo = {
      lines: [sha1, sha2],
      commits: { [sha1]: { sha: sha1, author: 'An', time: 1, summary: 'old' }, [sha2]: { sha: sha2, author: 'Pieter', time: 2, summary: 'allow a' } },
      last: null,
    };
    expect(diff(fileItems, [], [], git).pending[0].commit).toMatchObject({ author: 'Pieter', summary: 'allow a' });
    expect(diff(fileItems, [], [], { ...git, lines: [sha1, null] }).pending[0].commit).toEqual({ sha: null });
  });

  // A removed line leaves no trace in git.lines: without `dirty` an uncommitted removal
  // would be shown as the last commit's, though that commit still has the rule.
  it('says not committed yet for a removal while the file has uncommitted edits', () => {
    const sha = '3'.repeat(40);
    const last = { sha, author: 'Alice', time: 1, summary: 'add rules incl. telemetry block' };
    const rows = [row('telemetry.example.com', 'deny', { source: 'project-file' })];
    const fileItems = items([{ host: 'a.com', action: 'allow' }]);
    const removal = (git: GitInfo) => diff(fileItems, [...rows, row('a.com', 'allow')], [], git).pending[0];
    expect(removal({ lines: [sha], commits: { [sha]: last }, last, dirty: true }).commit).toEqual({ sha: null });
    expect(removal({ lines: [sha], commits: { [sha]: last }, last, dirty: false }).commit).toEqual(last);
    // An older agent sends no `dirty`: a line not committed yet still tells.
    expect(removal({ lines: [sha, null], commits: { [sha]: last }, last }).commit).toEqual({ sha: null });
    expect(removal({ lines: [sha], commits: { [sha]: last }, last }).commit).toEqual(last);
  });
});
