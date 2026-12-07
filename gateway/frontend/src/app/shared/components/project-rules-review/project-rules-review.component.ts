import { ChangeDetectionStrategy, Component, Input } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { RelTimePipe } from '../../pipes/rel-time.pipe';
import { ProjectRuleChange, ProjectRuleChoice, ProjectRuleCommit, ProjectRulesDecision, ProjectRulesFile } from '../../../core/services/api.service';

/** The user's choices per folder + change id. Not set: a pending change stays Later, a declined one stays declined. */
export type ProjectRuleChoices = Map<string, ProjectRuleChoice>;
const keyOf = (folder: string, id: string) => `${folder}\n${id}`;

/** The choices as the gateway takes them: one entry per readable file with something to decide (pending ones record Later). */
export function toDecisions(files: ProjectRulesFile[], choices: ProjectRuleChoices): ProjectRulesDecision[] {
  return files.flatMap((f) => {
    if (f.status !== 'ok' || !f.hash) return [];
    const decisions = Object.fromEntries([...f.pending, ...f.declined].flatMap((c) => {
      const choice = choices.get(keyOf(f.folder, c.id));
      return choice ? [[c.id, choice]] : [];
    }));
    return f.pending.length || Object.keys(decisions).length ? [{ folder: f.folder, hash: f.hash, decisions }] : [];
  });
}

/** What the pending changes will get: untouched ones stay Later. */
export function countChoices(files: ProjectRulesFile[], choices: ProjectRuleChoices): Record<ProjectRuleChoice, number> {
  const n = { apply: 0, decline: 0, later: 0 };
  for (const f of files) for (const c of f.pending) n[choices.get(keyOf(f.folder, c.id)) ?? 'later']++;
  return n;
}

const rel = new RelTimePipe();

/**
 * A project's huddle.json changes, per file: what changes against what the
 * container has, who changed it in which commit, and an Apply / Decline / Later
 * choice per change. Nothing is pre-selected. Shared by the start dialog and the
 * container page; the parent sends the choices (toDecisions).
 */
@Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'app-project-rules-review',
  standalone: true,
  imports: [NgTemplateOutlet],
  template: `
    @for (f of files; track f.folder) {
      @if (f.status === 'unavailable') {
        <p class="pr-note pr-note--warn">Couldn't check huddle.json in {{ f.folder }}: {{ f.error }}</p>
      } @else if (f.status === 'invalid') {
        <p class="pr-note pr-note--bad">huddle.json in {{ f.folder }} has an error, so none of its rules are offered: {{ f.error }}</p>
      } @else if (f.status === 'ok' && (f.pending.length || f.declined.length || f.managed.length || (showApplied && f.applied.length))) {
        <div class="pr-file">
          <div class="pr-head">
            <span><strong>huddle.json</strong> <span class="pr-muted">in {{ f.folder }}</span></span>
            @if (f.lastCommit) { <span class="pr-muted">last commit: {{ who(f.lastCommit) }}</span> }
            @if (f.uncommitted) { <span class="pr-warn" title="huddle.json was changed after its last commit; changes from those edits say “not committed yet”.">+ edits not committed yet</span> }
            @if (f.pending.length) {
              <span class="pr-spacer"></span>
              <button type="button" class="btn btn-ghost btn-sm" (click)="selectAll(f, true)">Select all</button>
              <button type="button" class="btn btn-ghost btn-sm" (click)="selectAll(f, false)">Deselect all</button>
            }
          </div>
          @if (f.skipped?.length) { <p class="pr-muted">Skipped, needs a newer Huddle: {{ f.skipped!.join(', ') }}</p> }
          @for (c of f.pending; track c.id) { <ng-container *ngTemplateOutlet="row; context: { f, c, pending: true }" /> }
          @if (f.declined.length) {
            <details><summary>Declined ({{ f.declined.length }})</summary>
              @for (c of f.declined; track c.id) { <ng-container *ngTemplateOutlet="row; context: { f, c, pending: false }" /> }
            </details>
          }
          @if (f.managed.length) {
            <details><summary>Managed elsewhere ({{ f.managed.length }})</summary>
              @for (c of f.managed; track c.id) { <ng-container *ngTemplateOutlet="row; context: { f, c, pending: false }" /> }
            </details>
          }
          @if (showApplied && f.applied.length) {
            <details><summary>Applied ({{ f.applied.length }})</summary>
              @for (a of f.applied; track a.item_key) {
                <div class="pr-row"><span class="pr-sign">✓</span><div class="pr-main"><strong>{{ a.item_key }}</strong>
                  <div class="pr-muted">{{ who(a.commit) }} · applied {{ ago(a.decided_at) }}</div></div></div>
              }
            </details>
          }
        </div>
      }
    }

    <ng-template #row let-f="f" let-c="c" let-pending="pending">
      <div class="pr-row">
        <span class="pr-sign pr-sign--{{ c.kind }}">{{ c.kind === 'add' ? '+' : c.kind === 'change' ? '~' : '−' }}</span>
        <div class="pr-main">
          <div><strong>{{ what(c) }}</strong>@if (c.kind === 'remove') { @if (c.notFromFile) { <span class="pr-tag" title="Not in huddle.json: your own rule, or one Huddle added. Remove it to match the shared file, or keep it.">not from huddle.json</span> } @else { <span class="pr-muted"> (removed from huddle.json)</span> } }
            @if (c.item.reason) { <span class="pr-muted"> — {{ c.item.reason }}</span> }</div>
          <div class="pr-muted">{{ who(c.commit) }}{{ c.commit ? ' · ' : '' }}{{ label(c) }}</div>
          @if (c.risky) { <div class="pr-warn">⚠ {{ c.risky }}</div> }
          @if (c.note) { <div class="pr-muted">{{ c.note }}</div> }
          @if (c.conflict) { <div class="pr-warn">conflicts with huddle.json in {{ c.conflict }}: apply only one</div> }
          @if (c.needs) { <div class="pr-muted">only together with the host's "only listed paths" change</div> }
          @if (c.managedBy) { <div class="pr-muted">managed by {{ c.managedBy }}; change it there</div> }
        </div>
        @if (!c.managedBy) {
          <div class="pr-choice" role="group">
            @for (opt of options; track opt) {
              <button type="button" class="btn btn-sm" [class.on]="choice(f, c, pending) === opt" (click)="set(f, c, opt, pending)">{{ opt }}</button>
            }
          </div>
        }
      </div>
    </ng-template>
  `,
  styles: [`
    .pr-file { border: 1px solid var(--border); border-radius: var(--radius-sm); padding: .5rem .75rem; margin: .5rem 0; }
    .pr-head { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin-bottom: .25rem; }
    /* A long folder path has no spaces to break at: let it wrap instead of widening the dialog. */
    .pr-head > span { min-width: 0; overflow-wrap: anywhere; }
    .pr-spacer { flex: 1; }
    .pr-row { display: flex; gap: .6rem; align-items: flex-start; padding: .4rem 0; border-top: 1px solid var(--border); font-size: 13px; }
    .pr-main { flex: 1; min-width: 0; overflow-wrap: anywhere; }
    .pr-sign { flex: 0 0 1rem; font-weight: 700; text-align: center; }
    .pr-sign--add { color: var(--success); }
    .pr-sign--change { color: var(--warning); }
    .pr-sign--remove { color: var(--danger); }
    .pr-muted { color: var(--text-muted); font-size: 12px; }
    .pr-warn { color: var(--warning); font-size: 12px; }
    .pr-tag { margin-left: .4rem; padding: 0 .35rem; border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: 11px; color: var(--text-muted); }
    .pr-note { font-size: 12px; margin: .25rem 0; }
    .pr-note--warn { color: var(--warning); }
    .pr-note--bad { color: var(--danger); }
    .pr-choice { display: flex; gap: 2px; flex: 0 0 auto; }
    .pr-choice .btn { text-transform: capitalize; }
    .pr-choice .btn.on { background: var(--accent); color: #fff; border-color: var(--accent); }
    details summary { cursor: pointer; font-size: 12px; color: var(--text-muted); margin-top: .4rem; }
  `],
})
export class ProjectRulesReviewComponent {
  @Input({ required: true }) files: ProjectRulesFile[] = [];
  @Input({ required: true }) choices!: ProjectRuleChoices;
  /** The container page also lists what was applied. */
  @Input() showApplied = false;

  readonly options: ProjectRuleChoice[] = ['apply', 'decline', 'later'];

  /** Untouched: a pending change shows Later, a declined one Decline. */
  choice(f: ProjectRulesFile, c: ProjectRuleChange, pending: boolean): ProjectRuleChoice {
    return this.choices.get(keyOf(f.folder, c.id)) ?? (pending ? 'later' : 'decline');
  }

  set(f: ProjectRulesFile, c: ProjectRuleChange, opt: ProjectRuleChoice, pending: boolean): void {
    const key = keyOf(f.folder, c.id);
    if (opt === (pending ? 'later' : 'decline')) this.choices.delete(key);
    else this.choices.set(key, opt);
    // A path goes with its host's "only listed paths" change: applying the path applies
    // the host too, and taking Apply off the host takes it off its paths.
    const all = [...f.pending, ...f.declined];
    const host = all.find((x) => x.id === c.needs);
    if (opt === 'apply' && host) this.choices.set(keyOf(f.folder, host.id), 'apply');
    if (opt !== 'apply') for (const p of all) if (p.needs === c.id) this.choices.delete(keyOf(f.folder, p.id));
    // Two files can't both set one rule: applying one puts the other back to Later.
    if (opt !== 'apply' || !c.conflict) return;
    const other = this.files.find((x) => x.folder === c.conflict);
    for (const o of other?.pending ?? []) if (o.item.key === c.item.key) this.choices.delete(keyOf(other!.folder, o.id));
  }

  /** Select all marks every pending change Apply; Deselect all takes back every choice in the file, also one Apply put on a declined host. */
  selectAll(f: ProjectRulesFile, on: boolean): void {
    if (on) for (const c of f.pending) this.set(f, c, 'apply', true);
    else for (const c of [...f.pending, ...f.declined]) this.choices.delete(keyOf(f.folder, c.id));
  }

  what(c: ProjectRuleChange): string {
    const i = c.item;
    const s = i.pathOnly ? `only listed paths on ${i.key}` : `${i.action}${i.noIntercept ? ' (no TLS inspection)' : ''}`;
    return c.kind === 'change' ? `${i.key}: ${c.current} → ${s}` : i.pathOnly ? s : `${s} ${i.key}`;
  }

  who(commit: ProjectRuleCommit | null | undefined): string {
    if (!commit) return '';
    if (commit.sha === null) return 'not committed yet';
    return `${commit.author} · ${commit.sha.slice(0, 7)} · ${commit.summary} · ${this.ago(commit.time)}`;
  }

  label(c: ProjectRuleChange): string {
    if (c.label === 'waiting') return `waiting since ${this.ago(c.since ?? 0)}`;
    if (c.label === 'declined-earlier' && c.kind === 'remove') return 'you kept an earlier version of this rule';
    if (c.label === 'declined-earlier') return `you declined an earlier version${c.declinedCommit?.sha ? ` (${c.declinedCommit.sha.slice(0, 7)})` : ''}`;
    return 'new';
  }

  ago(unix: number): string {
    const t = rel.transform(unix);
    return t === 'just now' ? t : `${t} ago`;
  }
}
