import { ChangeDetectionStrategy, Component, effect, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ModalService } from '../../../core/services/modal.service';
import { ApiService } from '../../../core/services/api.service';
import { StateService } from '../../../core/services/state.service';
import { DockerImage, IDE_OPTIONS, IdeName } from '../../../core/models/container.model';
import { EnvMapping } from '../../../core/services/api.service';
import { FmtBytesPipe } from '../../pipes/fmt-bytes.pipe';
import { FolderSelectComponent } from '../../components/folder-select/folder-select.component';
import { FolderPickerModalComponent } from '../folder-picker-modal/folder-picker-modal.component';
import { ProjectRulesFile } from '../../../core/services/api.service';
import { ProjectRuleChoices, ProjectRulesReviewComponent, countChoices, toDecisions } from '../../components/project-rules-review/project-rules-review.component';

// Remembers the last-used multi-folder layout so the modal pre-fills it next time.
const REMEMBER_KEY = 'huddle.start-modal.v1';

interface RememberedLayout {
  mode: 'single' | 'multi';
  workspace: string;
  mounts: { hostPath: string; containerPath: string }[];
}

@Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'app-start-container-modal',
  standalone: true,
  imports: [FormsModule, FmtBytesPipe, FolderSelectComponent, FolderPickerModalComponent, ProjectRulesReviewComponent],
  templateUrl: './start-container-modal.component.html',
  styles: [`
    .mount-row { display: flex; gap: .5rem; align-items: center; }
    .mount-row .mount-host { flex: 1; min-width: 0; }
    .mount-row .mount-arrow { flex: 0 0 auto; color: var(--text-muted); }
    .mount-row input { flex: 1; min-width: 0; }
    .mount-row .btn { flex: 0 0 auto; }
    .env-row { display: flex; align-items: center; gap: .5rem; font-size: 13px; margin: .15rem 0; }
    .env-row .env-name { flex: 0 1 auto; }
    .env-row .env-var { color: var(--text-muted); font-size: 12px; }
    .env-row .env-secret {
      flex: 0 0 auto; font-size: 11px; text-transform: uppercase; letter-spacing: .04em;
      color: var(--accent); border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
      padding: 0 .3rem;
    }

    .mount-hint { font-size: 12px; color: var(--text-muted); margin: -.25rem 0 .5rem; }
    .mount-add { display: flex; gap: .5rem; }
  `]
})
export class StartContainerModalComponent {
  modalService = inject(ModalService);
  private api = inject(ApiService);
  private state = inject(StateService);

  images: DockerImage[] = [];
  baseImage = '';
  // True until the default image of the current IDE is known, so the list says
  // "Loading" instead of "No images available".
  imagesLoading = false;
  selectedImage = '';
  // Sentinel option value for a free-text image reference.
  readonly CUSTOM_IMAGE = '__custom__';
  customImage = '';
  readonly ideOptions = IDE_OPTIONS;
  // Preselected from the Default IDE setting once it loads, unless the user
  // already picked one in the meantime.
  ide: IdeName = 'intellij';
  private ideTouched = false;
  // Counts the openings of the dialog, so an answer meant for an earlier one is dropped.
  private opening = 0;
  mode: 'single' | 'multi' = 'single';
  workspace = '';
  mounts: { hostPath: string; containerPath: string }[] = [];
  folderPickerOpen = false;
  containerName = '';
  nameTouched = false;
  empty = false;
  error = '';
  status = '';
  loading = false;
  // Non-global env mappings offered as a choice (#108); the global ones are
  // injected by the gateway regardless.
  envMappings: EnvMapping[] = [];
  selectedEnvMappingIds = new Set<number>();
  rememberEnvMappings = false;
  private envSelectionTouched = false;
  private envLoadedKey = '';
  private envRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  // The project's huddle.json rule changes (docs/project-file.md): shown when
  // there is something to decide or a file Huddle could not read.
  projectFiles: ProjectRulesFile[] = [];
  projectChoices: ProjectRuleChoices = new Map();
  private rulesKey = '';
  private rulesTimer: ReturnType<typeof setTimeout> | null = null;

  get open() { return this.modalService.startOpen(); }

  constructor() {
    effect(() => {
      if (this.modalService.startOpen()) {
        this.onOpen();
      }
    });
  }

  onOpen(): void {
    this.opening++;
    this.clearImages();
    this.selectedImage = '';
    this.ide = 'intellij';
    this.ideTouched = false;
    this.mode = 'single';
    this.workspace = '';
    this.mounts = [];
    this.containerName = '';
    this.nameTouched = false;
    this.empty = false;
    this.error = '';
    this.status = '';
    this.loading = false;
    this.envMappings = [];
    this.selectedEnvMappingIds = new Set<number>();
    this.rememberEnvMappings = false;
    this.envSelectionTouched = false;
    this.envLoadedKey = '';
    this.projectFiles = [];
    this.projectChoices = new Map();
    this.rulesKey = '';
    this.restoreRemembered();
    this.loadEnvMappings();
    this.applyDefaultIde();
  }

  // The image list depends on the IDE, so it loads once the default is known.
  // Without the setting (older gateway, failed request) IntelliJ stays.
  // An answer that arrives after the dialog was closed and opened again is
  // dropped: that opening asked for the setting itself.
  private applyDefaultIde(): void {
    const opening = this.opening;
    this.api.getSettings().subscribe({
      next: (s) => {
        if (opening !== this.opening || this.ideTouched) return; // the user picked one; onIdeChange loaded its images
        if (s.defaultIde) this.ide = s.defaultIde;
        this.loadImagesForIde();
      },
      error: () => { if (opening === this.opening && !this.ideTouched) this.loadImagesForIde(); },
    });
  }

  // The IDE choice drives both the default base image and the snapshot filter.
  // Both endpoints are now IDE-specific; this method fetches them again.
  onIdeChange(): void {
    this.ideTouched = true;
    this.selectedImage = '';
    this.loadImagesForIde();
  }

  // The images of the previous opening or IDE are not offered while the new
  // ones load: they may belong to another IDE than the one shown.
  private clearImages(): void {
    this.images = [];
    this.baseImage = '';
    this.imagesLoading = true;
  }

  // A response for an IDE the user has since switched away from, or for an
  // earlier opening of the dialog, is dropped, so a slow earlier request cannot
  // overwrite the images of the current IDE.
  private loadImagesForIde(): void {
    const ide = this.ide;
    const opening = this.opening;
    const current = () => ide === this.ide && opening === this.opening;
    this.clearImages();
    this.api.getImages(ide).subscribe({ next: imgs => { if (current()) this.images = imgs; }, error: () => {} });
    this.api.getBaseImage(ide).subscribe({
      next: b => {
        if (!current()) return;
        this.baseImage = b.imageName;
        this.imagesLoading = false;
        if (!this.selectedImage) this.selectedImage = b.imageName;
      },
      error: () => {
        if (!current()) return;
        this.baseImage = '';
        this.imagesLoading = false;
      }
    });
  }

  toggleMultiMode(): void {
    this.mode = this.mode === 'multi' ? 'single' : 'multi';
    if (this.mode === 'multi') {
      this.workspace = '';
      if (this.mounts.length === 0) this.addMount();
    } else {
      this.mounts = [];
    }
    this.updateAutoName();
  }

  addMount(): void {
    this.mounts.push({ hostPath: '', containerPath: '' });
  }

  // Picking the folders of a multi-folder container one dialog at a time is a
  // lot of clicking for what is one decision. Browse once, Ctrl-click the
  // folders, and every one of them lands as its own row. Purely additive: rows
  // already filled in (including hand-typed paths) stay,
  // and a folder that is already mounted is not added twice.
  onFoldersPicked(paths: string[]): void {
    this.folderPickerOpen = false;
    const known = new Set(
      this.mounts.map((m) => m.hostPath.trim().toLowerCase()).filter(Boolean)
    );
    for (const path of paths) {
      if (known.has(path.toLowerCase())) continue;
      known.add(path.toLowerCase());
      let row = this.mounts.find((m) => !m.hostPath.trim());
      if (!row) {
        row = { hostPath: '', containerPath: '' };
        this.mounts.push(row);
      }
      this.onHostPathInput(row, path);
    }
  }

  removeMount(i: number): void {
    this.mounts.splice(i, 1);
    this.onMountInput();
  }

  onWorkspaceInput(value: string): void {
    this.workspace = value;
    this.updateAutoName();
  }

  // Picking several folders while the dialog is in single-folder mode is not a
  // mistake — it is the answer to a question we asked badly. Switch to
  // multi-folder mode and lay the folders out, instead of making the user back
  // out, tick the checkbox and pick them all over again.
  onWorkspacePicked(paths: string[]): void {
    if (paths.length < 2) return; // one folder: the text box already has it
    this.mode = 'multi';
    this.workspace = '';
    this.mounts = [];
    this.onFoldersPicked(paths);
  }

  /** Same from a mount row: the first folder fills the row, the rest add rows. */
  onMountPicked(paths: string[]): void {
    if (paths.length > 1) this.onFoldersPicked(paths.slice(1));
  }

  // Picking (or typing) a host folder fills in an empty container path with
  // /workspaces/<leaf>: that is what the single-folder mode does anyway, and it
  // is the answer in nearly every case. Only ever fills a BLANK field, so an
  // explicit choice is never overwritten.
  onHostPathInput(mount: { hostPath: string; containerPath: string }, value: string): void {
    mount.hostPath = value;
    if (!mount.containerPath.trim()) {
      const leaf = value.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
      if (leaf && !leaf.endsWith(':')) mount.containerPath = `/workspaces/${leaf}`;
    }
    this.onMountInput();
  }

  onMountInput(): void {
    this.updateAutoName();
    this.scheduleEnvRefresh();
  }

  // Called on every folder change: the project rules depend on the folders and the name.
  private updateAutoName(): void {
    this.scheduleRulesCheck();
    if (this.nameTouched) return;
    if (this.empty) {
      this.containerName = 'devcontainer-empty';
      return;
    }
    if (this.mode === 'multi') {
      const leaf = (this.mounts[0]?.containerPath ?? '').split('/').filter(Boolean).pop() ?? '';
      this.containerName = leaf ? `devcontainer-${leaf}` : '';
      return;
    }
    const leaf = this.workspace.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
    this.containerName = leaf ? `devcontainer-${leaf}` : '';
  }

  onEmptyToggle(): void {
    if (this.empty) {
      this.workspace = '';
      this.mounts = [];
      this.mode = 'single';
      if (!this.nameTouched && !this.containerName) {
        this.containerName = 'devcontainer-empty';
      }
    }
    this.updateAutoName();
  }

  private imageToStart(): string {
    return this.selectedImage === this.CUSTOM_IMAGE ? this.customImage.trim() : this.selectedImage;
  }

  private validate(): string | null {
    if (!this.imageToStart() || !this.containerName) return 'All fields are required';
    if (this.empty) return null;
    if (this.mode === 'multi') {
      if (this.mounts.length === 0) return 'Add at least one folder';
      const seen = new Set<string>();
      for (const m of this.mounts) {
        const hostPath = m.hostPath.trim();
        const containerPath = m.containerPath.trim();
        if (!hostPath || !containerPath) return 'Every folder needs a host path and a container path';
        if (!containerPath.startsWith('/')) return `Container path must be absolute: "${containerPath}"`;
        if (seen.has(containerPath)) return `Duplicate container path: ${containerPath}`;
        seen.add(containerPath);
      }
      return null;
    }
    if (!this.workspace) return 'All fields are required';
    return null;
  }

  confirm(): void {
    const err = this.validate();
    if (err) { this.error = err; return; }
    this.error = '';
    this.loading = true;
    this.status = this.selectedImage === this.CUSTOM_IMAGE
      ? 'Preparing custom image (first time takes a few minutes)…'
      : 'Starting container…';
    const isMulti = this.mode === 'multi' && !this.empty;
    this.api.startContainer({
      image: this.imageToStart(),
      ide: this.ide,
      workspace: this.mode === 'single' ? this.workspace : '',
      mounts: isMulti
        ? this.mounts.map(m => ({ hostPath: m.hostPath.trim(), containerPath: m.containerPath.trim() }))
        : undefined,
      containerName: this.containerName,
      empty: this.empty,
      envMappingIds: [...this.selectedEnvMappingIds],
      rememberEnvMappings: this.rememberEnvMappings && !!this.envRememberKey(),
      projectRules: toDecisions(this.projectFiles, this.projectChoices),
    }).subscribe({
      next: () => { this.remember(); this.loading = false; this.modalService.closeStart(); this.state.loadAll(); },
      error: (err) => {
        this.error = err.message; this.status = ''; this.loading = false;
        // huddle.json changed after it was shown, or the agent can't read it now: show what it is now
        // (an unreadable file is left out, so the next Start goes ahead without it).
        if (err.code === 'file_changed' || err.code === 'unavailable') { this.rulesKey = ''; this.scheduleRulesCheck(); }
      },
    });
  }

  startLabel(): string {
    if (!this.projectFiles.some((f) => f.pending.length)) return 'Start';
    const n = countChoices(this.projectFiles, this.projectChoices);
    return `Start (${n.apply} apply · ${n.decline} decline · ${n.later} later)`;
  }

  private projectFolders(): string[] {
    if (this.empty) return [];
    if (this.mode === 'multi') return this.mounts.map((m) => m.hostPath.trim()).filter(Boolean);
    return this.workspace.trim() ? [this.workspace.trim()] : [];
  }

  // Typed character by character, like the env mappings: check on a pause, and
  // drop an answer for folders or a name that have changed since.
  scheduleRulesCheck(): void {
    if (this.rulesTimer !== null) clearTimeout(this.rulesTimer);
    this.rulesTimer = setTimeout(() => {
      this.rulesTimer = null;
      const folders = this.projectFolders();
      const key = [this.containerName, ...folders].join('\n');
      if (key === this.rulesKey) return;
      this.rulesKey = key;
      this.projectFiles = [];
      this.projectChoices = new Map();
      if (!folders.length || !this.containerName) return;
      this.api.checkProjectRules(this.containerName, folders).subscribe({
        next: ({ files }) => {
          if (key !== this.rulesKey) return;
          this.projectFiles = files.filter((f) => f.status === 'unavailable' || f.status === 'invalid' || f.pending.length);
        },
        // A bad folder name while typing, or an older gateway: nothing to show, never blocks a start.
        error: () => {},
      });
    }, 400);
  }

  private remember(): void {
    if (this.empty) return;
    const layout: RememberedLayout = {
      mode: this.mode,
      workspace: this.workspace,
      mounts: this.mounts.map(m => ({ hostPath: m.hostPath.trim(), containerPath: m.containerPath.trim() })),
    };
    try { localStorage.setItem(REMEMBER_KEY, JSON.stringify(layout)); } catch { /* storage unavailable */ }
  }

  private restoreRemembered(): void {
    let layout: RememberedLayout | null = null;
    try {
      const raw = localStorage.getItem(REMEMBER_KEY);
      if (raw) layout = JSON.parse(raw) as RememberedLayout;
    } catch { layout = null; }
    if (!layout) return;
    if (layout.mode === 'multi' && layout.mounts?.length) {
      this.mode = 'multi';
      this.mounts = layout.mounts.map(m => ({ hostPath: m.hostPath ?? '', containerPath: m.containerPath ?? '' }));
    } else if (layout.workspace) {
      this.workspace = layout.workspace;
    }
    this.updateAutoName();
  }

  close(): void { this.modalService.closeStart(); }

  // ── Environment variable mappings (#108) ────────────────────────────────────

  /** Only the non-global ones are a choice; globals are always injected. */
  optionalEnvMappings(): EnvMapping[] {
    return this.envMappings.filter(m => !m.is_global && m.enabled);
  }

  isEnvSelected(id: number): boolean {
    return this.selectedEnvMappingIds.has(id);
  }

  toggleEnvMapping(id: number): void {
    if (this.selectedEnvMappingIds.has(id)) this.selectedEnvMappingIds.delete(id);
    else this.selectedEnvMappingIds.add(id);
    // From here on the ticks are the user's, so a folder change must not
    // silently overwrite them with what was remembered.
    this.envSelectionTouched = true;
  }

  /**
   * The folder the "remember" choice is keyed on — the same one the gateway
   * derives: the workspace directory, or the first mount for a multi-folder
   * container.
   */
  envRememberKey(): string {
    if (this.empty) return '';
    if (this.mode === 'multi') return (this.mounts[0]?.hostPath ?? '').trim();
    return this.workspace.trim();
  }

  // The folder is typed or picked character by character, so reload on a short
  // pause instead of per keystroke, and only when the folder actually changed.
  private scheduleEnvRefresh(): void {
    if (this.envRefreshTimer !== null) clearTimeout(this.envRefreshTimer);
    this.envRefreshTimer = setTimeout(() => {
      this.envRefreshTimer = null;
      if (this.envRememberKey() !== this.envLoadedKey) this.loadEnvMappings();
    }, 300);
  }

  private loadEnvMappings(): void {
    const key = this.envRememberKey();
    this.envLoadedKey = key;
    this.api.getEnvMappings(key || undefined).subscribe({
      next: (mappings) => {
        this.envMappings = mappings;
        // Pre-tick what was remembered for this folder — unless the user has
        // already made their own choice in this dialog.
        if (this.envSelectionTouched) return;
        this.selectedEnvMappingIds = new Set(
          mappings.filter(m => m.remembered && !m.is_global && m.enabled).map(m => m.id),
        );
        this.rememberEnvMappings = this.selectedEnvMappingIds.size > 0;
      },
      // No mappings configured is the normal case, and a failure here must never
      // block starting a container.
      error: () => { this.envMappings = []; },
    });
  }

}
