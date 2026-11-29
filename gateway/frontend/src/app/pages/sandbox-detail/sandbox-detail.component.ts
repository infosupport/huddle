import { ChangeDetectionStrategy, Component, inject, signal, computed, DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ApiService, HOST_PIPE_OFFLINE_HINT, SandboxInfo, isHostPipeOffline, isProviderDisabled, providerFeatures } from '../../core/services/api.service';
import { StateService } from '../../core/services/state.service';
import { Rule } from '../../core/models/rule.model';
import { PendingRequestsComponent, buildDomainRequests, buildPathRequests } from '../../shared/components/pending-requests/pending-requests.component';
import { IconComponent } from '../../shared/components/icon/icon.component';
import { FirewallGroupsPanelComponent } from '../firewall/firewall-groups-panel.component';

// Detail of one sandbox of an environment provider. Its firewall scope is
// `<provider>:<name>` (the identity the egress listener gives it), so pending
// requests and rules are the ones with that container_id.
@Component({
  selector: 'app-sandbox-detail',
  changeDetection: ChangeDetectionStrategy.Eager,
  standalone: true,
  imports: [RouterLink, IconComponent, PendingRequestsComponent, FirewallGroupsPanelComponent],
  templateUrl: './sandbox-detail.component.html',
  styleUrls: ['../container-detail/container-detail.component.css'],
})
export class SandboxDetailComponent {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private api = inject(ApiService);
  private state = inject(StateService);
  private destroyRef = inject(DestroyRef);

  readonly provider = this.route.snapshot.paramMap.get('provider') ?? '';
  readonly name = this.route.snapshot.paramMap.get('name') ?? '';
  readonly scope = `${this.provider}:${this.name}`;

  providerLabel = signal(this.provider);
  /** Its traffic goes through the Huddle firewall (false for Firebrick: its own network rules); null until known. */
  firewall = signal<boolean | null>(null);
  sandbox = signal<SandboxInfo | null>(null);
  loading = signal(true);
  error = signal<string | null>(null);
  busy = signal<string | null>(null);
  ideStatus = signal('');
  sshHost = signal<string | null>(null);
  private rules = signal<Rule[]>([]);

  // Same derivation as a devcontainer's pending requests: its own rules plus the global path-mode markers.
  requested = computed(() => buildDomainRequests(this.rules().filter(r => r.container_id === this.scope)));
  pathRequests = computed(() => buildPathRequests(
    this.rules().filter(r => r.container_id === this.scope),
    this.rules().filter(r => !r.container_id),
  ));
  running = computed(() => /up|run/i.test(this.sandbox()?.status || ''));

  constructor() {
    this.state.rules$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(r => this.rules.set(r));
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.api.listEnvironments().subscribe({
      next: ({ providers }) => {
        const p = (providers ?? []).find(x => x.id === this.provider);
        if (p) { this.providerLabel.set(p.label); this.firewall.set(providerFeatures(p).firewall); }
      },
      error: () => undefined,
    });
    this.api.listSandboxes(this.provider).subscribe({
      next: ({ sandboxes }) => {
        const s = (sandboxes ?? []).find(x => x.name === this.name) ?? null;
        this.sandbox.set(s);
        this.error.set(s ? null : `Sandbox "${this.name}" does not exist (anymore).`);
        this.loading.set(false);
      },
      error: (e) => {
        this.loading.set(false);
        this.error.set(isProviderDisabled(e) ? `${this.providerLabel()} is switched off in Huddle.`
          : isHostPipeOffline(e) ? HOST_PIPE_OFFLINE_HINT : e?.message || 'could not list the sandboxes');
      },
    });
  }

  // The link opens VS Code (Remote-SSH) or the JetBrains Toolbox App on this machine;
  // both reach the sandbox through the `<name>.sbx` alias `sbx setup ssh` wrote.
  connectIde(ide: 'vscode' | 'jetbrains'): void {
    this.ideStatus.set('Preparing SSH…');
    this.api.getSandboxIdeLink(this.provider, this.name, ide).subscribe({
      next: ({ link, sshHost }) => {
        this.sshHost.set(sshHost);
        const prefix = ide === 'vscode' ? 'vscode://' : 'jetbrains://gateway/ssh/environment?';
        if (typeof link !== 'string' || !link.startsWith(prefix)) { this.ideStatus.set('Unexpected link from the gateway; not opened.'); return; }
        this.ideStatus.set('');
        window.open(link, '_self');
      },
      error: (e) => this.ideStatus.set(isHostPipeOffline(e) ? HOST_PIPE_OFFLINE_HINT : e?.message || 'could not prepare SSH'),
    });
  }

  remove(): void {
    if (!confirm(`Remove sandbox "${this.name}"? This deletes the sandbox and everything inside it.`)) return;
    this.busy.set('Removing…');
    this.api.removeSandbox(this.provider, this.name, true).subscribe({
      next: () => this.router.navigate(['/dev-environments']),
      error: (e) => { this.busy.set(null); this.error.set('✗ ' + (e?.message || 'remove failed')); },
    });
  }
}
