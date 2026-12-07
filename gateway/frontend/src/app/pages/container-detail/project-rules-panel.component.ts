import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, Output, inject } from '@angular/core';
import { ApiService, ProjectRulesFile } from '../../core/services/api.service';
import { ProjectRuleChoices, ProjectRulesReviewComponent, toDecisions } from '../../shared/components/project-rules-review/project-rules-review.component';

/** The host folders a devcontainer was started on, from its labels (gateway/src/docker.ts). */
export function projectFolders(labels: Record<string, string> | undefined): string[] {
  try {
    const mounts = JSON.parse(labels?.['com.intellij.devcontainer.mounts'] ?? '[]') as { hostPath?: string }[];
    if (Array.isArray(mounts) && mounts.length) return mounts.map((m) => m.hostPath ?? '').filter(Boolean);
  } catch { /* no mounts label */ }
  const source = labels?.['com.intellij.devcontainer.sources.path'];
  return source ? [source] : [];
}

/**
 * The project's huddle.json rules for a running devcontainer (docs/project-file.md):
 * what is waiting, declined and applied, re-checked on demand after a `git pull`.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'app-project-rules-panel',
  standalone: true,
  imports: [ProjectRulesReviewComponent],
  template: `
    @if (files.length || error) {
      <section class="cd-sec">
        <div class="cd-sec__head">
          <h2 class="cd-sec__title">Project <span class="em">rules</span></h2>
          <p class="cd-sec__sub">— from huddle.json · {{ waiting() ? waiting() + ' waiting' : 'up to date' }}</p>
          <span style="flex:1"></span>
          <button class="btn btn-ghost btn-sm" [disabled]="busy" (click)="check()">Check now</button>
          @if (waiting() || choices.size) {
            <button class="btn btn--accent btn-sm" [disabled]="busy" (click)="save()">Save choices</button>
          }
        </div>
        @if (error) { <p class="form-error">{{ error }}</p> }
        @if (status) { <p class="form-status">{{ status }}</p> }
        <app-project-rules-review [files]="files" [choices]="choices" [showApplied]="true" />
      </section>
    }
  `,
})
export class ProjectRulesPanelComponent implements OnChanges {
  private api = inject(ApiService);
  @Input({ required: true }) container = '';
  @Input() labels: Record<string, string> | undefined;
  /** Rules were applied: the page reloads its rule lists. */
  @Output() changed = new EventEmitter<void>();

  files: ProjectRulesFile[] = [];
  choices: ProjectRuleChoices = new Map();
  error = '';
  status = '';
  busy = false;
  private key = '';

  ngOnChanges(): void {
    const key = [this.container, ...projectFolders(this.labels)].join('\n');
    if (key !== this.key) { this.key = key; this.check(); }
  }

  waiting(): number {
    return this.files.reduce((n, f) => n + f.pending.length, 0);
  }

  /** `notice`: why the list was checked again, kept on screen once the new list is in. */
  check(notice = ''): void {
    const folders = projectFolders(this.labels);
    if (!folders.length) return;
    this.busy = true;
    this.api.checkProjectRules(this.container, folders).subscribe({
      next: ({ files }) => {
        this.files = files.filter((f) => f.status !== 'none');
        this.choices = new Map();
        this.error = notice;
        this.busy = false;
      },
      error: (err) => { this.error = err.message; this.busy = false; },
    });
  }

  save(): void {
    this.busy = true;
    this.status = '';
    this.api.decideProjectRules(this.container, toDecisions(this.files, this.choices)).subscribe({
      next: (r) => {
        this.status = `${r.applied} applied, ${r.declined} declined, ${r.later} later.`;
        if (r.applied) this.changed.emit();
        this.check();
      },
      // A file that changed since it was shown, or that can't be read now: show what it is now,
      // and say why the choices are gone (nothing was saved).
      error: (err) => {
        this.error = err.message;
        this.busy = false;
        if (err.code === 'file_changed' || err.code === 'unavailable') this.check(`${err.message}. Nothing was saved; choose again.`);
      },
    });
  }
}
