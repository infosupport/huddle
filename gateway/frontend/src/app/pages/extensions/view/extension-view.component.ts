import { Component, OnInit, OnDestroy, ElementRef, ViewChild, inject, ChangeDetectionStrategy } from '@angular/core';
import { Subscription } from 'rxjs';
import { ActivatedRoute, Router } from '@angular/router';
import { ApiService } from '../../../core/services/api.service';

@Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'app-extension-view',
  standalone: true,
  template: `
    <div class="ext-view-wrap">
      @if (error) {
        <p class="empty-note">{{ error }}</p>
      } @else if (!ready) {
        <p class="empty-note">Loading extension…</p>
      }
      <div #host class="ext-host"></div>
    </div>
  `,
  styles: [`
    :host { display: contents; }
    .ext-view-wrap { display: flex; flex-direction: column; flex: 1; min-height: 0; padding: 0; }
    .ext-host { flex: 1; }
    .empty-note { padding: 24px; color: var(--text-muted); }
  `]
})
export class ExtensionViewComponent implements OnInit, OnDestroy {
  @ViewChild('host', { static: true }) hostRef!: ElementRef<HTMLDivElement>;
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private api = inject(ApiService);

  ready = false;
  error: string | null = null;

  private scriptEl: HTMLScriptElement | null = null;
  private params?: Subscription;
  private generation = 0;

  // The router reuses this view when only :id or :repo changes, so every change remounts.
  ngOnInit(): void {
    this.params = this.route.paramMap.subscribe((map) => {
      this.hostRef.nativeElement.replaceChildren();
      this.ready = false;
      this.error = null;
      this.loadExtension(++this.generation, map.get('id')!, map.get('repo') ?? undefined);
    });
  }

  private loadExtension(generation: number, id: string, repo?: string): void {
    this.api.getExtensions().subscribe({
      next: (exts) => {
        if (generation !== this.generation) return;
        const ext = exts.find(e => e.id === id);
        if (!ext) { this.error = `Extension "${id}" not found.`; return; }
        this.mountWebComponent(id, ext.name, repo);
      },
      error: () => { this.error = 'Could not fetch the extension list.'; }
    });
  }

  private mountWebComponent(id: string, name: string, initialRepo?: string): void {
    const tagName = `ext-${id}`;
    const scriptSrc = `/ext/${id}/component.js`;

    const generation = this.generation;
    const mount = () => {
      if (generation !== this.generation) return;
      const el = document.createElement(tagName);
      if (initialRepo) el.setAttribute('initial-repo', initialRepo);

      // Listen for navigation events dispatched by the web component
      el.addEventListener('ext-navigate', (e: Event) => {
        const repo = (e as CustomEvent).detail?.repo as string | undefined;
        if (repo) {
          this.router.navigate(['/extensions/view', id, repo]);
        } else {
          this.router.navigate(['/extensions/view', id]);
        }
      });

      this.hostRef.nativeElement.appendChild(el);
      this.ready = true;
    };

    if (customElements.get(tagName)) { mount(); return; }

    this.scriptEl = document.createElement('script');
    this.scriptEl.src = scriptSrc;
    this.scriptEl.onload = () => {
      customElements.whenDefined(tagName).then(mount);
    };
    this.scriptEl.onerror = () => {
      this.error = `"${name}" has no in-app UI (component.js is missing). Open the extension via the Open button.`;
    };
    document.head.appendChild(this.scriptEl);
  }

  ngOnDestroy(): void {
    this.params?.unsubscribe();
    this.hostRef.nativeElement.innerHTML = '';
  }
}
