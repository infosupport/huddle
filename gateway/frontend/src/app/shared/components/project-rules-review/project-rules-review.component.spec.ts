import { ProjectRulesFile } from '../../../core/services/api.service';
import { ProjectRuleChoices, ProjectRulesReviewComponent, countChoices, toDecisions } from './project-rules-review.component';

// The choices behind the huddle.json review: nothing pre-selected, untouched =
// Later, and two files can never both get Apply for one rule.
const change = (id: string, more: object = {}) => {
  const [kind, key, action] = id.split(':');
  return { id, kind, label: 'new', item: { key, host: key, path: null, action, pathOnly: false, noIntercept: false }, ...more } as any;
};
const file = (folder: string, pending: any[], declined: any[] = []): ProjectRulesFile =>
  ({ folder, status: 'ok', hash: 'h-' + folder, pending, declined, managed: [], applied: [] });

describe('project rules review', () => {
  let review: ProjectRulesReviewComponent;
  let choices: ProjectRuleChoices;
  const files = [
    file('/a', [change('add:x.com:allow', { conflict: '/b' }), change('add:y.com:deny')], [change('add:z.com:allow')]),
    file('/b', [change('add:x.com:deny', { conflict: '/a' })]),
  ];

  beforeEach(() => {
    choices = new Map();
    review = new ProjectRulesReviewComponent();
    review.files = files;
    review.choices = choices;
  });

  it('starts with nothing chosen: every pending change is Later, declined ones stay declined', () => {
    expect(countChoices(files, choices)).toEqual({ apply: 0, decline: 0, later: 3 });
    expect(review.choice(files[0], files[0].declined[0], false)).toBe('decline');
    expect(toDecisions(files, choices)).toEqual([
      { folder: '/a', hash: 'h-/a', decisions: {} },
      { folder: '/b', hash: 'h-/b', decisions: {} },
    ]);
  });

  it('select all only marks Apply; deselect all puts them back to Later', () => {
    review.selectAll(files[0], true);
    expect(countChoices(files, choices)).toEqual({ apply: 2, decline: 0, later: 1 });
    review.selectAll(files[0], false);
    expect(choices.size).toBe(0);
  });

  it('applying one side of a conflict puts the other back to Later', () => {
    review.set(files[1], files[1].pending[0], 'apply', true);
    review.set(files[0], files[0].pending[0], 'apply', true);
    expect(toDecisions(files, choices).map((d) => d.decisions)).toEqual([{ 'add:x.com:allow': 'apply' }, {}]);
  });

  it("applying a path applies its host's change too; taking Apply off the host takes it off the path", () => {
    const f = file('/c', [change('add:a.com:path-only'), change('add:a.com/x:allow', { needs: 'add:a.com:path-only' })]);
    review.files = [f];
    review.set(f, f.pending[1], 'apply', true);
    expect(toDecisions([f], choices)[0].decisions).toEqual({ 'add:a.com:path-only': 'apply', 'add:a.com/x:allow': 'apply' });
    review.set(f, f.pending[0], 'decline', true);
    expect(toDecisions([f], choices)[0].decisions).toEqual({ 'add:a.com:path-only': 'decline' });
  });

  it('deselect all also takes back an Apply that a path put on its declined host', () => {
    const f = file('/c', [change('add:a.com/x:allow', { needs: 'change:a.com:path-only' })], [change('change:a.com:path-only')]);
    review.files = [f];
    review.selectAll(f, true);
    expect(toDecisions([f], choices)[0].decisions).toEqual({ 'add:a.com/x:allow': 'apply', 'change:a.com:path-only': 'apply' });
    review.selectAll(f, false);
    expect(choices.size).toBe(0);
  });

  it('a re-asked removal says the user kept an earlier version', () => {
    expect(review.label(change('remove:a.com:allow', { label: 'declined-earlier' }))).toBe('you kept an earlier version of this rule');
  });

  it('a declined rule can be applied after all', () => {
    review.set(files[0], files[0].declined[0], 'apply', false);
    expect(toDecisions(files, choices)[0].decisions).toEqual({ 'add:z.com:allow': 'apply' });
  });
});
