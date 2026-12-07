import { describe, it, expect } from 'vitest';
import { chooseProjectRules, describeChange, plain, type CheckedFile } from '../src/project-rules';

const change = (id: string, more: Record<string, unknown> = {}) => {
  const [kind, key, fp] = id.split(':');
  return { id, kind, label: 'new', item: { key, host: key, path: null, action: fp, pathOnly: false, noIntercept: false }, ...more } as any;
};
const file = (folder: string, pending: any[]): CheckedFile => ({ folder, status: 'ok', hash: 'h', pending, declined: [], managed: [], applied: [] });
const noPrompt = async () => { throw new Error('should not ask'); };

describe('describeChange', () => {
  it('shows what changes, why, who and the risk', () => {
    const c = change('change:a.com:allow', { current: 'deny', risky: 'deny → allow', item: { key: 'a.com', host: 'a.com', path: null, action: 'allow', reason: 'npm' },
      commit: { sha: 'abcdef1234', author: 'Pieter', time: 0, summary: 'open npm' } });
    expect(describeChange(c)).toMatch(/~ a\.com +deny → allow.*npm[\s\S]*Pieter · abcdef1 · open npm[\s\S]*deny → allow/);
    expect(describeChange(change('add:b.com:deny', { commit: { sha: null } }))).toMatch(/\+ deny b\.com[\s\S]*not committed yet/);
    expect(describeChange(change('remove:c.com:allow', { notFromFile: true }))).toMatch(/− allow c\.com.*\[not from huddle\.json\]/);
    expect(describeChange(change('remove:d.com:allow'))).toMatch(/− allow d\.com \(removed from huddle\.json\)/);
    expect(describeChange(change('remove:e.com:deny', { label: 'declined-earlier' }))).toMatch(/you kept an earlier version of this rule/);
  });

  it('drops control characters from text the project wrote', () => {
    const c = change('add:a.com:allow', { item: { key: 'a.com', host: 'a.com', path: null, action: 'allow', reason: 'npm\x1b[2J\x1b]0;title\x07 ok' },
      commit: { sha: 'abcdef1234', author: 'Eve‮', time: 0, summary: 'fine\r\x1b[1Aspoofed' } });
    const out = describeChange(c);
    expect(out).not.toMatch(/\x1b\[2J|\x1b\]0;|\x07|\r|‮|\x1b\[1A/);
    expect(out).toMatch(/npm\[2J\]0;title ok[\s\S]*Eve · abcdef1 · fine \[1Aspoofed/);
    expect(plain('a\tb\nc\u0085d')).toBe('a b cd');
  });
});

describe('chooseProjectRules', () => {
  const files = [file('/a', [change('add:a.com:allow'), change('add:b.com:deny')])];

  it('applies or declines all with a flag, without asking', async () => {
    expect(await chooseProjectRules(files, { mode: 'apply', interactive: false, prompt: noPrompt }))
      .toEqual([{ folder: '/a', hash: 'h', decisions: { 'add:a.com:allow': 'apply', 'add:b.com:deny': 'apply' } }]);
    expect((await chooseProjectRules(files, { mode: 'decline', interactive: false, prompt: noPrompt }))[0].decisions)
      .toEqual({ 'add:a.com:allow': 'decline', 'add:b.com:deny': 'decline' });
  });

  it('leaves everything for later without a terminal', async () => {
    expect((await chooseProjectRules(files, { mode: 'ask', interactive: false, prompt: noPrompt }))[0].decisions).toEqual({});
  });

  it('asks all at once, or one by one', async () => {
    const keys = (seq: string[]) => async () => seq.shift()!;
    expect((await chooseProjectRules(files, { mode: 'ask', interactive: true, prompt: keys(['L']) }))[0].decisions)
      .toEqual({ 'add:a.com:allow': 'later', 'add:b.com:deny': 'later' });
    expect((await chooseProjectRules(files, { mode: 'ask', interactive: true, prompt: keys(['r', 'a', 'd']) }))[0].decisions)
      .toEqual({ 'add:a.com:allow': 'apply', 'add:b.com:deny': 'decline' });
    expect((await chooseProjectRules(files, { mode: 'ask', interactive: true, prompt: keys(['R', 'd', 'a']) }))[0].decisions)
      .toEqual({ 'add:a.com:allow': 'decline', 'add:b.com:deny': 'apply' });
    await expect(chooseProjectRules(files, { mode: 'ask', interactive: true, prompt: keys(['q']) })).rejects.toThrow(/cancelled/);
  });

  it("applies a path only together with its host's change", async () => {
    const host = change('add:a.com:path-only');
    const path = change('add:a.com/x:allow', { needs: 'add:a.com:path-only' });
    const keys = (seq: string[]) => async () => seq.shift()!;
    expect((await chooseProjectRules([file('/a', [host, path])], { mode: 'ask', interactive: true, prompt: keys(['r', 'd', 'a']) }))[0].decisions)
      .toEqual({ 'add:a.com:path-only': 'decline', 'add:a.com/x:allow': 'later' });
    expect((await chooseProjectRules([file('/a', [host, path])], { mode: 'apply', interactive: false, prompt: noPrompt }))[0].decisions)
      .toEqual({ 'add:a.com:path-only': 'apply', 'add:a.com/x:allow': 'apply' });
  });

  it('never settles a conflict by "all": the user picks one side', async () => {
    const two = [file('/a', [change('add:x.com:allow', { conflict: '/b' })]), file('/b', [change('add:x.com:deny', { conflict: '/a' })])];
    const out = await chooseProjectRules(two, { mode: 'apply', interactive: false, prompt: noPrompt });
    expect(out.map((f) => f.decisions)).toEqual([{ 'add:x.com:allow': 'later' }, { 'add:x.com:deny': 'later' }]);
    // One by one the user picks: applying the other side too is refused.
    const keys = (seq: string[]) => async () => seq.shift()!;
    const picked = await chooseProjectRules(two, { mode: 'ask', interactive: true, prompt: keys(['r', 'a', 'r', 'a']) });
    expect(picked.map((f) => f.decisions)).toEqual([{ 'add:x.com:allow': 'apply' }, { 'add:x.com:deny': 'later' }]);
  });

  it('applies a rule from two files that agree on it in both', async () => {
    const two = [file('/a', [change('add:x.com:allow')]), file('/b', [change('add:x.com:allow')])];
    const out = await chooseProjectRules(two, { mode: 'apply', interactive: false, prompt: noPrompt });
    expect(out.map((f) => f.decisions)).toEqual([{ 'add:x.com:allow': 'apply' }, { 'add:x.com:allow': 'apply' }]);
  });

  it('--apply-project-rules also applies what was declined before; other modes leave a Decline alone', async () => {
    const f: CheckedFile = { ...file('/a', [change('add:a.com:allow')]), declined: [change('add:b.com:deny', { label: 'declined-earlier' })] };
    expect((await chooseProjectRules([f], { mode: 'apply', interactive: false, prompt: noPrompt }))[0].decisions)
      .toEqual({ 'add:a.com:allow': 'apply', 'add:b.com:deny': 'apply' });
    expect((await chooseProjectRules([f], { mode: 'decline', interactive: false, prompt: noPrompt }))[0].decisions)
      .toEqual({ 'add:a.com:allow': 'decline' });
    // Only declined changes, nothing pending: nothing to ask about unless it's --apply-project-rules.
    const onlyDeclined: CheckedFile = { ...f, pending: [] };
    expect(await chooseProjectRules([onlyDeclined], { mode: 'ask', interactive: true, prompt: noPrompt })).toEqual([]);
    // A declined change that conflicts stays declined: "later" would undo the Decline.
    const conflicting: CheckedFile = { ...file('/a', []), declined: [change('add:b.com:deny', { conflict: '/b' })] };
    expect((await chooseProjectRules([conflicting], { mode: 'apply', interactive: false, prompt: noPrompt }))[0].decisions).toEqual({});
  });
});
