import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { StartContainerModalComponent } from './start-container-modal.component';
import { ApiService } from '../../../core/services/api.service';
import { ModalService } from '../../../core/services/modal.service';
import { StateService } from '../../../core/services/state.service';

describe('StartContainerModal', () => {
  let settings: Subject<{ defaultIde?: string }>[];
  let api: any;
  let modal: ModalService;

  function open() {
    const fixture = TestBed.createComponent(StartContainerModalComponent);
    modal.openStart();
    fixture.detectChanges();
    return { fixture, c: fixture.componentInstance };
  }

  beforeEach(async () => {
    try { localStorage.clear(); } catch { /* no storage */ }
    settings = [];
    api = {
      getSettings: vi.fn(() => { const s = new Subject<{ defaultIde?: string }>(); settings.push(s); return s; }),
      getImages: vi.fn(() => of([])),
      getBaseImage: vi.fn((ide: string) => of({ imageName: `huddle-${ide}` })),
      getEnvMappings: vi.fn(() => of([])),
    };
    await TestBed.configureTestingModule({
      providers: [{ provide: ApiService, useValue: api }, { provide: StateService, useValue: {} }, ModalService],
    }).compileComponents();
    TestBed.overrideComponent(StartContainerModalComponent, { set: { template: '' } });
    modal = TestBed.inject(ModalService);
  });

  it('preselects the default IDE from the settings', () => {
    const { c } = open();
    settings[0].next({ defaultIde: 'vscode' });
    expect(c.ide).toBe('vscode');
    expect(c.baseImage).toBe('huddle-vscode');
  });

  it('keeps the IDE the user picked before the settings arrived', () => {
    const { c } = open();
    c.ide = 'rider';
    c.onIdeChange();
    settings[0].next({ defaultIde: 'vscode' });
    expect(c.ide).toBe('rider');
  });

  it('ignores the settings of an earlier opening of the dialog', () => {
    const { fixture, c } = open();
    modal.closeStart();
    fixture.detectChanges();
    modal.openStart();
    fixture.detectChanges();
    expect(settings.length).toBe(2);

    settings[1].next({ defaultIde: 'vscode' });
    // The default changed between the two openings; the first answer arrives last.
    settings[0].next({ defaultIde: 'rider' });

    expect(c.ide).toBe('vscode');
    expect(c.baseImage).toBe('huddle-vscode');
  });

  it('ignores the images of an earlier opening of the dialog', () => {
    const images: Subject<any[]>[] = [];
    const bases: Subject<{ imageName: string }>[] = [];
    api.getImages = vi.fn(() => { const s = new Subject<any[]>(); images.push(s); return s; });
    api.getBaseImage = vi.fn(() => { const s = new Subject<{ imageName: string }>(); bases.push(s); return s; });
    const { fixture, c } = open();
    settings[0].next({ defaultIde: 'vscode' });
    modal.closeStart();
    fixture.detectChanges();
    modal.openStart();
    fixture.detectChanges();
    settings[1].next({ defaultIde: 'vscode' });
    expect(bases.length).toBe(2);

    images[1].next([{ name: 'new-image' }]);
    bases[1].next({ imageName: 'huddle-vscode' });
    // The first opening's answers, for the same IDE, arrive last.
    images[0].next([{ name: 'old-image' }]);
    bases[0].error(new Error('gateway unreachable'));

    expect(c.images).toEqual([{ name: 'new-image' }]);
    expect(c.baseImage).toBe('huddle-vscode');
    expect(c.selectedImage).toBe('huddle-vscode');
  });

  it('does not offer the images of an earlier opening while the new ones load', () => {
    const bases: Subject<{ imageName: string }>[] = [];
    api.getImages = vi.fn(() => of([{ name: 'vscode-snapshot' }]));
    api.getBaseImage = vi.fn(() => { const s = new Subject<{ imageName: string }>(); bases.push(s); return s; });
    const { fixture, c } = open();
    settings[0].next({ defaultIde: 'vscode' });
    bases[0].next({ imageName: 'huddle-vscode' });
    expect(c.imagesLoading).toBe(false);
    modal.closeStart();
    fixture.detectChanges();

    modal.openStart();
    fixture.detectChanges();

    expect(c.images).toEqual([]);
    expect(c.baseImage).toBe('');
    expect(c.imagesLoading).toBe(true);

    settings[1].next({ defaultIde: 'vscode' });
    bases[1].next({ imageName: 'huddle-vscode' });
    expect(c.imagesLoading).toBe(false);
    expect(c.baseImage).toBe('huddle-vscode');
  });

  it('does not offer the images of the previous IDE while the new ones load', () => {
    const bases: Subject<{ imageName: string }>[] = [];
    api.getImages = vi.fn((ide: string) => of([{ name: `${ide}-snapshot` }]));
    api.getBaseImage = vi.fn(() => { const s = new Subject<{ imageName: string }>(); bases.push(s); return s; });
    const { c } = open();
    settings[0].next({ defaultIde: 'vscode' });
    bases[0].next({ imageName: 'huddle-vscode' });

    c.ide = 'rider';
    c.onIdeChange();
    expect(c.baseImage).toBe('');
    expect(c.imagesLoading).toBe(true);

    bases[1].error(new Error('gateway unreachable'));
    expect(c.imagesLoading).toBe(false);
    expect(c.images).toEqual([{ name: 'rider-snapshot' }]);
  });
});
