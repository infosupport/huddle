import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ApiService } from '../../core/services/api.service';
import { ProjectRulesPanelComponent } from './project-rules-panel.component';

// Saving choices on a file that changed meanwhile: nothing is saved, the list is
// checked again, and the panel keeps saying why the choices are gone.
describe('project rules panel', () => {
  const file = (id: string) => ({ folder: '/p', status: 'ok', hash: 'h', pending: [{ id, kind: 'add', label: 'new', item: { key: 'a.com' } }], declined: [], managed: [], applied: [] });
  let checks = 0;
  const api = {
    checkProjectRules: () => { checks++; return of({ files: [file(checks === 1 ? 'add:a.com:allow' : 'add:a.com:allow,no-tls')] }); },
    decideProjectRules: () => throwError(() => Object.assign(new Error('huddle.json in /p changed since it was checked; check it again'), { code: 'file_changed' })),
  };

  it('keeps the "file changed" message after it checked again', () => {
    TestBed.configureTestingModule({ providers: [{ provide: ApiService, useValue: api }] });
    const panel = TestBed.runInInjectionContext(() => new ProjectRulesPanelComponent());
    panel.container = 'dc';
    panel.labels = { 'com.intellij.devcontainer.sources.path': '/p' };
    panel.ngOnChanges();
    panel.choices.set('/p\nadd:a.com:allow', 'apply');
    panel.save();
    expect(checks).toBe(2);
    expect(panel.files[0].pending[0].id).toBe('add:a.com:allow,no-tls');
    expect(panel.choices.size).toBe(0);
    expect(panel.error).toMatch(/changed since it was checked.*Nothing was saved/);
    expect(panel.busy).toBe(false);
  });
});
