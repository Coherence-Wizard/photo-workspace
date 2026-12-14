import { watch, FSWatcher } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { clearStoredThumbnails } from './thumbnail-store';
import { trackVaultStartup } from './vault-startup';
import type { HelpSection } from './helper-help';
import { registerAdvanced, advancedSettings } from './advanced';
import { Plugin, PluginSettingTab, Setting, Modal, Notice, FileSystemAdapter, WorkspaceLeaf, TFolder, TFile, normalizePath, AbstractInputSuggest } from 'obsidian';
import { join, dirname, basename, extname, relative, isAbsolute, sep } from 'node:path';
import { reconcileSavedRecipes } from './save-edits';
import { ExportPhotos } from './export';
import { trashPhotoFiles } from './system';
import { Bridge } from './bridge';
import { DEFAULT_SETTINGS, Settings, CatalogInfo, MetadataPatch, WriteResult, Recipe, Photo, freshRecipe, TagChange, parsePhotoTags } from './types';
import { TagsView, FiltersView, BrowserView, InspectorView, VIEW_TYPES } from './views';

export default class PhotoWorkspace extends Plugin {
  settings: Settings = structuredClone(DEFAULT_SETTINGS);
  bridge!: Bridge;
  catalog: CatalogInfo | null = null;
  activeBrowser: BrowserView | null = null;
  readonly events = new EventTarget();
  clipboard: { mode: 'copy' | 'move'; ids: number[]; catalog: string } | null = null;
  scanning = false;
  scanResult: { key: string; text: string; verified: boolean; errors: string[] } | null = null;
  busy = false;
  cancelled = false;
  status = 'Choose a photo folder to begin';
  private saveChain = Promise.resolve();
  private draftChain = Promise.resolve();
  private staging = 0;
  applyingDrafts = false;
  get pendingFiles(): number { return Object.keys(this.catalog?.tagDrafts ?? {}).length; }
  private faceTagStatus?: HTMLElement;

  async onload(): Promise<void> {
    const stored = { ...await this.loadData() };
    // Retire connection settings without touching saved recipes, tags, or undo data.
    delete stored.sourceMode; delete stored.databasePath; delete stored.rootMappings;
    this.settings = { ...structuredClone(DEFAULT_SETTINGS), ...stored };
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) { new Notice('Coherence Photo requires desktop filesystem access.'); return; }
    trackVaultStartup(this, adapter);
    this.bridge = new Bridge(() => this.settings, join(adapter.getBasePath(), this.app.vault.configDir, 'plugins', this.manifest.id, 'local-data'), adapter.getBasePath());
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (file instanceof TFolder && this.settings.photoFolder === adapter.getBasePath()) this.moveFolderColors(oldPath, file.path);
    }));
    this.registerEvent(this.app.vault.on('delete', file => {
      if (file instanceof TFolder && this.settings.photoFolder === adapter.getBasePath()) this.moveFolderColors(file.path, null);
    }));
    this.registerView(VIEW_TYPES.tags, leaf => new TagsView(leaf, this));
    this.registerView(VIEW_TYPES.filters, leaf => new FiltersView(leaf, this));
    this.registerView(VIEW_TYPES.browser, leaf => new BrowserView(leaf, this));
    this.registerView(VIEW_TYPES.inspector, leaf => new InspectorView(leaf, this));
    this.addRibbonIcon('images', 'Open photo library', () => { void this.openWorkspace(); });
    this.addCommand({ id: 'open-workspace', name: 'Open photo library', callback: () => { void this.openWorkspace(); } });
    this.addCommand({ id: 'reset-layout', name: 'Reset photo pane layout', callback: () => {
      for (const type of Object.values(VIEW_TYPES)) this.app.workspace.detachLeavesOfType(type);
      void this.openWorkspace();
    } });
    this.addCommand({ id: 'configure', name: 'Configure collection connection', callback: () => this.openSettings() });
    this.addCommand({ id: 'refresh', name: 'Refresh photo catalog', callback: () => { void this.refresh(); } });
    this.addCommand({ id: 'assign-tags', name: 'Assign tags to selected photos', callback: () => this.tagPrompt() });
    this.addCommand({ id: 'undo-metadata', name: 'Undo last metadata batch', callback: () => { void this.undo(); } });
    const photoCommand = (id: string, name: string, available: () => boolean, run: () => void) => this.addCommand({ id, name, checkCallback: checking => { const enabled = available(); if (enabled && !checking) run(); return enabled; } });
    const hasPhotos = () => !!this.activeBrowser && !!this.catalog;
    const hasSelection = () => hasPhotos() && !!this.activeBrowser?.selected.size && !this.busy && !this.scanning;
    for (let rating = 0; rating <= 5; rating++) photoCommand(`rate-${rating}`, rating ? `Assign ${rating}-star rating to selected photos` : 'Clear rating of selected photos', hasSelection, () => { void this.apply({ rating }); });
    photoCommand('preview-photo', 'Open photo preview', () => hasPhotos() && !!this.activeBrowser?.photos.length, () => {
      const browser = this.activeBrowser!;
      const photo = browser.photos.find(p => browser.selected.has(p.id)) ?? browser.photos[0];
      if (photo) void browser.openPhoto(photo);
    });
    photoCommand('adjust-crop', 'Adjust or cancel crop', () => hasPhotos() && this.activeBrowser?.mode === 'preview', () => { const browser = this.activeBrowser!; if (browser.cropMode) browser.finishCrop(false); else browser.beginCrop(); });
    photoCommand('rotate-photo', 'Rotate selected photos clockwise', hasSelection, () => { void this.activeBrowser?.rotateSelected(); });
    photoCommand('previous-photo', 'Select previous photo', hasPhotos, () => { void this.activeBrowser?.navigate(-1); });
    photoCommand('next-photo', 'Select next photo', hasPhotos, () => { void this.activeBrowser?.navigate(1); });
    photoCommand('save-edits', 'Save image edits to original files', hasPhotos, () => { void this.activeBrowser?.saveEdits(); });
    photoCommand('undo-edits', 'Undo photo adjustment', hasPhotos, () => { void this.activeBrowser?.undoEdit(); });
    photoCommand('redo-edits', 'Redo photo adjustment', hasPhotos, () => this.activeBrowser?.redoRecipe());
    photoCommand('undo-saved-edits', 'Undo saved image edits', hasPhotos, () => { void this.activeBrowser?.undoSavedEdits(); });
    photoCommand('show-grid', 'Return to photo thumbnails', () => hasPhotos() && this.activeBrowser?.mode === 'preview', () => this.activeBrowser?.showGrid());
    photoCommand('export-photos', 'Export photos', hasPhotos, () => this.exportPhotos());
    photoCommand('feeling-lucky', 'Apply I’m Feeling Lucky to selected photos', hasSelection, () => { void this.luckyBatch(); });
    registerAdvanced(this);
    this.addSettingTab(new PhotoSettings(this));
    this.registerEvent(this.app.workspace.on('active-leaf-change', leaf => {
      if (leaf?.view instanceof BrowserView) { this.activeBrowser = leaf.view; this.watchFolder(leaf.view.filters.folderAbsolute); this.emit('selection'); this.emit('filters'); }
    }));
    this.registerObsidianProtocolHandler('photo-workspace', async params => {
      await this.openWorkspace();
      if (params.catalog !== this.catalog?.key) { new Notice('This link belongs to a different photo catalog.'); return; }
      try {
        const photo = await this.bridge.run<Photo>('photo', { id: Number(params.id) });
        await this.activeBrowser?.openPhoto(photo);
      } catch (error) { this.fail(error); }
    });
    this.app.workspace.onLayoutReady(() => {
      if (this.hasConnection()) void this.openCatalog();
      this.registerInterval(window.setInterval(() => { if (!this.busy && !this.scanning) void this.checkDrive(); }, 30000));
    });
  }
  onunload(): void { this.stopped = true; this.watchFolder(); this.bridge?.stop(); }
  private moveFolderColors(oldPath: string, newPath: string | null): void {
    const colors = this.settings.folderColors, prefix = '/' + oldPath;
    const entries = Object.entries(colors).filter(([key]) => key === prefix || key.startsWith(prefix + '/'));
    if (!entries.length) return;
    for (const [key, color] of entries) {
      delete colors[key];
      if (newPath !== null) colors['/' + newPath + key.slice(prefix.length)] = color;
    }
    this.emit('folder-colors');
    void this.save().catch(error => this.fail(error));
  }
  save(): Promise<void> {
    this.saveChain = this.saveChain.catch(() => {}).then(() => this.saveData(this.settings));
    return this.saveChain;
  }
  emit(type: string): void { this.events.dispatchEvent(new Event(type)); }
  subscribe(type: string, listener: () => void): () => void {
    this.events.addEventListener(type, listener); return () => this.events.removeEventListener(type, listener);
  }
  fail(error: unknown): void { this.status = error instanceof Error ? error.message : String(error); this.emit('status'); new Notice(this.status, 9000); }
  setFaceTagStatus(text: string): void {
    if (text) {
      this.faceTagStatus ??= this.addStatusBarItem();
      this.faceTagStatus.setText(text);
      this.faceTagStatus.show();
    } else {
      this.faceTagStatus?.hide();
    }
  }
  async ensureView(type: string, side: 'left' | 'right' | 'center'): Promise<WorkspaceLeaf> {
    let leaf = this.app.workspace.getLeavesOfType(type)[0];
    if (!leaf) {
      leaf = side === 'left' ? this.app.workspace.getLeftLeaf(false)! : side === 'right' ? this.app.workspace.getRightLeaf(false)! : this.app.workspace.getLeaf('tab');
      if (!leaf) throw new Error('Could not create photo workspace pane.');
      await leaf.setViewState({ type, active: true });
    }
    return leaf;
  }
  async openWorkspace(): Promise<void> {
    try {
      await this.ensureView(VIEW_TYPES.filters, 'left');
      const tags = await this.ensureView(VIEW_TYPES.tags, 'left');
      const inspector = await this.ensureView(VIEW_TYPES.inspector, 'right');
      const browser = await this.ensureView(VIEW_TYPES.browser, 'center');
      await this.app.workspace.revealLeaf(tags); await this.app.workspace.revealLeaf(inspector);
      await this.app.workspace.revealLeaf(browser);
      if (browser.view instanceof BrowserView) this.activeBrowser = browser.view;
      if (!this.catalog && this.hasConnection()) await this.openCatalog();
      else this.emit('selection');
      if (!this.hasConnection()) this.openSettings();
    } catch (error) { this.fail(error); }
  }
  hasConnection(): boolean { return !!this.settings.photoFolder; }
  connectionKey(settings = this.settings): string { return JSON.stringify([settings.photoFolder]); }
  openSettings(section?: HelpSection): void { new ConnectionModal(this, section).open(); }
  private watcher?: FSWatcher;
  private changeTimer?: number;
  private probing = false;
  private opening?: Promise<void>;
  private stopped = false;
  get online(): boolean { return !!this.bridge?.online; }

  async selectLibrary(path: string): Promise<void> {
    if (this.busy || this.scanning || this.staging || this.opening) { new Notice('Wait for the current operation to finish.'); return; }
    if (!isAbsolute(path)) { new Notice('Enter an absolute folder path.'); return; }
    await this.activeBrowser?.flushRecipe();
    const s = this.settings;
    (s.libraryColors ??= {})[s.photoFolder] = s.folderColors;
    s.photoFolder = resolve(path);
    s.folderColors = s.libraryColors[s.photoFolder] ?? {};
    this.watchFolder();
    this.catalog = null; this.clipboard = null; this.scanResult = null; this.bridge.online = false;
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPES.browser)) {
      if (leaf.view instanceof BrowserView) leaf.view.filters = {};
    }
    this.emit('catalog'); this.emit('filters');
    await this.save(); await this.openCatalog();
  }

  openCatalog(): Promise<void> {
    return this.opening ??= this.loadCatalog().finally(() => { this.opening = undefined; });
  }

  private async loadCatalog(): Promise<void> {
    this.status = 'Opening local catalog…'; this.emit('status');
    void this.checkDrive();
    try {
      const catalog = await this.bridge.run<CatalogInfo>('catalog');
      if (this.stopped) return;
      this.catalog = catalog;
      catalog.roots[0].online = this.online;
      this.watchFolder(this.activeBrowser?.filters.folderAbsolute);
      this.status = catalog.count.toLocaleString() + ' photos · Local catalog';
      this.emit('catalog');
      await reconcileSavedRecipes(this);
    } catch (error) {
      this.status = error instanceof Error ? error.message : String(error);
      this.emit('status');
    }
    this.emit('status');
  }

  async workOffline(offline: boolean): Promise<void> {
    if (this.scanning || this.busy) { new Notice('Wait for the current operation to finish.'); return; }
    this.settings.workOffline = offline;
    if (offline) {
      this.bridge.online = false;
      this.watchFolder();
      if (this.catalog) this.catalog.roots[0].online = false;
      this.emit('drive'); this.emit('directories'); this.emit('status');
    }
    await this.save();
    if (!offline) await this.checkDrive();
  }

  async checkDrive(): Promise<void> {
    if (!this.hasConnection() || this.probing || this.stopped || this.settings.workOffline) return;
    this.probing = true;
    const folder = this.settings.photoFolder;
    let online = false;
    try {
      const state = await this.bridge.run<{ online: boolean; volume: string }>('probe');
      if (this.settings.workOffline || folder !== this.settings.photoFolder || this.stopped) return;
      online = state.online;
      if (online && state.volume && !this.settings.volumeIds?.[folder]) {
        (this.settings.volumeIds ??= {})[folder] = state.volume;
        await this.save();
      }
    } catch { online = false; }
    finally { this.probing = false; }
    if (this.settings.workOffline || folder !== this.settings.photoFolder || this.stopped || online === this.online) return;
    this.bridge.online = online;
    if (this.catalog) {
      this.catalog.roots[0].online = online;
      this.watchFolder(online ? this.activeBrowser?.filters.folderAbsolute : undefined);
      this.emit('directories'); this.emit('drive');
    }
    this.emit('status');
  }

  async directories(path: string): Promise<string[]> {
    const root = this.catalog?.roots[0].path;
    if (!root || !this.online || await realpath(path) !== path) return [];
    const rel = relative(root, path);
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return [];
    return (await readdir(path, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== '$RECYCLE.BIN' && entry.name !== 'System Volume Information')
      .map(entry => join(path, entry.name));
  }

  // One nonrecursive watch, so opening a drive never registers thousands of watchers.
  watchFolder(path?: string): void {
    this.watcher?.close(); this.watcher = undefined;
    window.clearTimeout(this.changeTimer);
    const root = this.catalog?.roots[0].path;
    if (!this.online || !root || !path || !this.settings.watchFolders) return;
    const rel = relative(root, path);
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return;
    const key = this.connectionKey();
    try {
      const watcher = this.watcher = watch(path, { persistent: false }, (_, name) => {
        if (name?.startsWith('.') || this.busy || this.scanning || this.activeBrowser?.filters.folderAbsolute !== path) return;
        window.clearTimeout(this.changeTimer);
        this.changeTimer = window.setTimeout(() => {
          if (this.online && this.activeBrowser?.filters.folderAbsolute === path && key === this.connectionKey() && !this.busy && !this.scanning && this.activeBrowser?.mode === 'grid' && !this.activeBrowser.selected.size) {
            void this.refresh(path);
          }
        }, 2200);
      });
      watcher.on('error', () => { watcher.close(); void this.checkDrive(); });
    } catch { /* Some filesystems require manual refresh. */ }
  }

  renameExternal(path: string): void {
    const root = this.catalog?.roots[0].path, key = this.catalog?.key;
    if (!root || !this.online || !path) return;
    new TextPrompt(this, 'Rename folder', 'Enter a new name for this photo folder.', basename(path), async value => {
      const name = value.trim();
      if (!name || name.startsWith('.') || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name === basename(path)) return;
      if (this.catalog?.key !== key || !this.online || this.busy || this.scanning) return;
      const source = join(root, path), target = join(dirname(source), name);
      this.busy = true;
      try {
        await this.bridge.run('rename-external', {source, target, catalog:key});
        this.moveFolderColors(path, relative(root, target).split(sep).join('/'));
        for (const item of [...this.settings.savedFilters, ...(this.activeBrowser ? [this.activeBrowser] : [])]) {
          const f = item.filters.folderAbsolute;
          if (f === source || f?.startsWith(source + sep)) item.filters.folderAbsolute = target + f.slice(source.length);
        }
        await this.save(); this.emit('directories'); await this.openCatalog();
        this.watchFolder(this.activeBrowser?.filters.folderAbsolute);
      } catch (error) { this.fail(error); }
      finally { this.busy = false; this.emit('status'); }
    }).open();
  }

  async refresh(scanFolder?: string): Promise<void> {
    if (this.opening) await this.opening;
    await this.checkDrive();
    if (!this.online) { new Notice('Connect the original photo drive before scanning.'); return; }
    if (this.busy || this.scanning) return;
    if (this.staging) await this.draftChain;
    if (this.busy || this.scanning) return;
    this.scanning = true; this.scanResult = null;
    const key = this.connectionKey();
    try {
      this.status = 'Finding photos…'; this.emit('status');
      const scanned = await this.bridge.run<CatalogInfo>('scan', {scanFolder}, progress => {
        this.status = `Reading metadata: ${progress.processed.toLocaleString()} / ${progress.total.toLocaleString()}${progress.errors ? ` · ${progress.errors} unreadable` : ''}`; this.emit('status');
      });
      if (key !== this.connectionKey()) return;
      if (scanFolder) {
        this.catalog = scanned;
        this.status = 'Folder refreshed · ' + (scanned.scanReport?.found ?? 0) + ' files · ' + (scanned.scanReport?.failed ?? 0) + ' unreadable';
        this.emit('directories'); this.emit('catalog'); return;
      }
      this.status = 'Checking saved photo edits…'; this.emit('status');
      await this.bridge.run('recover');
      this.status = 'Updating photo and folder counts…'; this.emit('status');
      this.catalog = await this.bridge.run<CatalogInfo>('catalog');
      this.status = 'Restoring saved adjustments…'; this.emit('status');
      await reconcileSavedRecipes(this);
      const report = scanned?.scanReport;
      const failed = report?.failed ?? 0;
      this.status = `${this.catalog.count.toLocaleString()} photos${failed ? ` · ${failed} unreadable` : ''}`;
      this.scanResult = { key, verified: !failed, text: `${failed ? 'Scan completed with warnings' : '✓ Verified'} · ${this.catalog.count.toLocaleString()} photos · ${this.catalog.tags.length.toLocaleString()} tags${failed ? ` · ${failed} unreadable` : ''}`, errors: report?.errors ?? [] };
      this.emit('directories'); this.emit('catalog');
    } catch (error) {
      this.scanResult = { key, verified: false, text: `Scan failed: ${error instanceof Error ? error.message : String(error)}`, errors: [] }; this.fail(error);
    } finally { this.scanning = false; this.emit('status'); }
  }
  private async updateCustomTags(tagChange: TagChange): Promise<void> {
    if (!this.catalog) return;
    const key = this.catalog.key;
    this.settings.customTags[key] = (this.settings.customTags[key] ?? []).flatMap(tag => (tagChange.fromTags ?? [tagChange.from]).some(from => tag === from || (tagChange.descendants && tag.startsWith(from + '/'))) ? (tagChange.to ? [tagChange.to + tag.slice(tagChange.from.length)] : []) : [tag]);
    await this.save();
  }

  private async stageTags(ids: number[], patch: MetadataPatch, tagChange?: TagChange): Promise<void> {
    const key = this.catalog!.key;
    const settings = structuredClone(this.settings);
    this.staging++;
    this.emit('drafts');
    const save = async () => {
      type Edit = { id: number; before: string[]; tags: string[]; queued: boolean };
      const edits = await this.bridge.run<Edit[]>('queue-tags', { settings, catalog: key, ids, patch, tagChange });
      const catalog = this.catalog;
      if (catalog?.key !== key) return;
      // Adjust the affected counts without recounting the entire collection.
      const counts = new Map(Object.entries(catalog.tagCounts));
      const ancestors = (tags: string[]) => {
        const paths = new Set<string>();
        for (const tag of tags) {
          const parts = tag.split('/');
          for (let i = 1; i <= parts.length; i++) paths.add(parts.slice(0, i).join('/'));
        }
        return paths;
      };
      const loaded = new Map(this.activeBrowser?.photos.map(photo => [photo.id, photo]));
      for (const edit of edits) {
        if (edit.queued) catalog.tagDrafts[edit.id] = edit.tags;
        else delete catalog.tagDrafts[edit.id];
        const photo = loaded.get(edit.id);
        if (photo) photo.tags = edit.tags;
        for (const tag of ancestors(edit.before)) counts.set(tag, (counts.get(tag) ?? 0) - 1);
        for (const tag of ancestors(edit.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
      catalog.tagCounts = Object.fromEntries([...counts].filter(([, count]) => count > 0));
      catalog.tags = Object.keys(catalog.tagCounts);
      if (tagChange) await this.updateCustomTags(tagChange);
      this.emit('tags'); this.emit('selection');
    };
    this.draftChain = this.draftChain.then(save).catch(error => this.fail(error)).finally(() => {
      this.staging--;
      this.emit('drafts');
    });
    await this.draftChain;
  }

  get savingDrafts(): boolean { return this.staging > 0; }

  async applyDrafts(): Promise<void> {
    await this.draftChain;
    const ids = Object.keys(this.catalog?.tagDrafts ?? {}).map(Number);
    if (!ids.length || this.applyingDrafts) return;
    this.applyingDrafts = true;
    try { await this.apply({}, ids, undefined, true); }
    finally { this.applyingDrafts = false; this.emit('drafts'); }
  }

  async discardDrafts(): Promise<void> {
    const catalog = this.catalog;
    if (!catalog || this.busy || this.scanning || this.staging) return;
    const ids = Object.keys(catalog.tagDrafts).map(Number);
    this.busy = true;
    try {
      await this.bridge.run('discard-tags', { catalog: catalog.key, ids });
      this.catalog = await this.bridge.run<CatalogInfo>('catalog');
      this.emit('tags');
    } catch (error) { this.fail(error); }
    finally { this.busy = false; this.emit('status'); }
    await this.activeBrowser?.reload(true);
  }

  async apply(patch: MetadataPatch, ids = [...(this.activeBrowser?.selected ?? [])], tagChange?: TagChange, applyDrafts = false): Promise<void> {
    if (this.scanning) { new Notice('Wait for the photo scan to finish.'); return; }
    if (!ids.length) { new Notice('Select one or more photos first.'); return; }
    if (!this.settings.writesEnabled) { new Notice('Enable metadata writing in the connection settings first.'); this.openSettings(); return; }
    if (this.busy) { new Notice('A metadata batch is already running.'); return; }
    if (!this.catalog) return;
    if (!applyDrafts && (tagChange || patch.addTags || patch.removeTags)) {
      if (this.settings.deferTags) return this.stageTags(ids, patch, tagChange);
      if (this.pendingFiles) { new Notice('Apply the pending tags in this collection first.'); return; }
    }
    if (!this.online) { new Notice('Connect the drive to write metadata. Enable Save tags in batches to prepare tags offline.'); return; }
    if (this.staging) await this.draftChain;
    if (this.busy || this.scanning) return;
    const catalog = this.catalog.key;
    this.busy = true; this.cancelled = false;
    this.emit('status');
    const connection = structuredClone(this.settings);
    const browser = this.activeBrowser;
    const batch = crypto.randomUUID(), errors: WriteResult['errors'] = [];
    let complete = 0;
    try {
      // Small batches expose progress and provide a cancellation boundary between groups.
      for (let start = 0; start < ids.length && !this.cancelled; start += 5) {
        this.status = `Saving metadata: ${start} / ${ids.length}…`; this.emit('status');
        const result = await this.bridge.run<WriteResult>('write', { settings: connection, ids: ids.slice(start, start + 5), patch, batch, tagChange, catalog, applyDrafts });
        errors.push(...result.errors); complete += result.successes.length;
        for (const success of result.successes) {
          if (applyDrafts) delete this.catalog.tagDrafts[success.id];
          browser?.updatePhoto(success.id, success.metadata);
        }
        if (applyDrafts) this.emit('drafts');
      }
      const skipped = errors.filter(e => e.skipped).length;
      this.status = [`${complete} saved`, skipped && `${skipped} unsupported (skipped)`, errors.length > skipped && `${errors.length - skipped} failed`, this.cancelled && 'batch cancelled'].filter(Boolean).join(' · ');
      new Notice(this.status, 7000);
      if (errors.length) new MessageModal(this, 'Metadata results', [this.status, ...errors.map(e => e.skipped ? e.error : `Photo ${e.id}: ${e.error}`)].join('\n\n')).open();
      if (tagChange && !errors.length && !this.cancelled) await this.updateCustomTags(tagChange);
      this.catalog = await this.bridge.run<CatalogInfo>('catalog', { settings: connection }); this.emit('tags'); this.emit('selection');
    } catch (error) { this.fail(error); }
    finally {
      this.busy = false; this.emit('status');
      if (this.connectionKey() !== this.connectionKey(connection)) await this.openCatalog();
    }
  }
  async undo(): Promise<void> {
    if (!this.online) { new Notice('Connect the photo drive to undo.'); return; }
    if (this.busy) return;
    this.busy = true;
    try {
      const result = await this.bridge.run<{ restored: number; errors: { error: string }[] }>('undo');
      new Notice(`Restored metadata for ${result.restored} photos.`);
      if (result.errors.length) new MessageModal(this, 'Undo conflicts', result.errors.map(e => e.error).join('\n')).open();
    } catch (error) { this.fail(error); }
    finally { this.busy = false; await this.openCatalog(); }
  }
  copyPhotos(ids: number[], cut = false): void {
    if (!this.catalog || !ids.length) return;
    this.clipboard = { mode: cut ? 'move' : 'copy', ids: [...ids], catalog: this.catalog.key };
    new Notice(`${ids.length} photos ready to ${cut ? 'move' : 'copy'}. Choose Paste on a destination photo or folder.`);
  }
  pastePhotos(directory: string): void {
    if (!this.online) { new Notice('Connect the photo drive to paste files.'); return; }
    const clipboard = this.clipboard;
    if (!clipboard || clipboard.catalog !== this.catalog?.key) { new Notice('Copy or cut photos from this collection first.'); return; }
    new TextPrompt(this, 'Paste photos', 'Enter a destination folder inside this photo collection. Existing files are never overwritten; copies receive a new filename when needed.', directory, destination => {
      if (clipboard.catalog !== this.catalog?.key) { new Notice('Collection changed. Copy or cut the photos again.'); return; }
      void this.fileBatch(clipboard.ids, async (id, connection) => {
        const photo = await this.bridge.run<Photo>('photo', { settings: connection, id });
        let path = join(destination.trim(), photo.name);
        if (clipboard.mode === 'copy') { const { existsSync } = await import('node:fs'); let suffix = 2; while (existsSync(path)) path = join(destination.trim(), `${basename(photo.name, extname(photo.name))}-copy-${suffix++}${extname(photo.name)}`); }
        await this.bridge.run('file-operation', { settings: connection, id, operation: clipboard.mode, destination: path });
      }, clipboard.mode === 'copy' ? destination.trim() : undefined).then(() => { if (clipboard.mode === 'move') this.clipboard = null; });
    }).open();
  }
  renameFolder(folder: TFolder): void {
    if (folder.isRoot()) return;
    const original = folder.path;
    new TextPrompt(this, 'Rename folder', 'Enter a new name for this folder.', folder.name, async input => {
      const name = input.trim();
      if (name === folder.name) return;
      if (!name || /^[.]+$/.test(name) || /[\\/:*?"<>|\x00-\x1f]/.test(name)) { new Notice('Enter a folder name without special characters or path separators.'); return; }
      const adapter = this.app.vault.adapter;
      if (!(adapter instanceof FileSystemAdapter) || folder.path !== original || !folder.parent) return;
      if (this.busy || this.scanning) { new Notice('Wait for the current photo operation to finish.'); return; }
      const destination = normalizePath([folder.parent.isRoot() ? '' : folder.parent.path, name].filter(Boolean).join('/'));
      const existing = this.app.vault.getAbstractFileByPath(destination);
      if (existing && existing !== folder) { new Notice('That name is already in use.'); return; }
      const source = join(adapter.getBasePath(), original), target = join(adapter.getBasePath(), destination);
      const inside = (parent: string, path: string) => {
        const rel = relative(parent, path);
        return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
      };
      const root = this.settings.photoFolder;
      if (root && inside(source, root)) { new Notice('This folder contains the configured photo collection. Rename it after choosing a different photo source in Settings.'); return; }
      const indexed = !!root && inside(root, source);
      this.busy = true;
      try {
        if (indexed) await this.bridge.run('prepare-folder-rename', { source, target });
        await this.app.fileManager.renameFile(folder, destination);
        if (indexed) await this.bridge.run('finish-folder-rename');
        const update = (filters: { folderAbsolute?: string }) => {
          if (filters.folderAbsolute && inside(source, filters.folderAbsolute)) filters.folderAbsolute = join(target, relative(source, filters.folderAbsolute));
        };
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPES.browser)) if (leaf.view instanceof BrowserView) update(leaf.view.filters);
        for (const entry of this.settings.savedFilters) update(entry.filters);
        await this.save();
        if (indexed) this.catalog = await this.bridge.run<CatalogInfo>('catalog');
        new Notice('Folder renamed.');
      } catch (error) { this.fail(error); }
      finally { this.busy = false; this.emit('catalog'); this.emit('filters'); }
    }).open();
  }
  renamePhoto(photo: Photo): void {
    if (!photo.path) return;
    const catalog = this.catalog?.key;
    new TextPrompt(this, 'Rename photo', 'Enter a filename, keeping its extension. Associated sidecars move with it.', photo.name, name => {
      if (!name.trim() || name !== basename(name) || /[\\/:*?"<>|]/.test(name)) { new Notice('Enter a filename without folder separators.'); return; }
      if (catalog !== this.catalog?.key) { new Notice('Collection changed. Reopen Rename.'); return; }
      void this.fileBatch([photo.id], (id, connection) => this.bridge.run('file-operation', { settings: connection, id, operation: 'move', destination: join(dirname(photo.path!), name.trim()) }));
    }).open();
  }
  deletePhotos(ids: number[], review?: { path: string; verify: () => Promise<void>; removed: () => void }): void {
    const catalog = this.catalog?.key;
    const subject = review ? '“' + review.path + '” and its associated sidecars' : ids.length === 1 ? '1 photo and its associated sidecars' : ids.length + ' photos and their associated sidecars';
    new ConfirmAction(this, 'Delete photos', `Move ${subject} to the system Trash/Recycle Bin? Restore them there if needed.`, 'Move to Trash', () => {
      if (catalog !== this.catalog?.key) { new Notice('Collection changed. Reopen Delete.'); return; }
      void this.trashSelected(ids, review).catch(error => this.fail(error));
    }).open();
  }
  private async trashSelected(ids: number[], review?: { path: string; verify: () => Promise<void>; removed: () => void }): Promise<void> {
    if (this.busy || this.scanning) { new Notice('Wait for the current photo operation to finish.'); return; }
    if (!this.online) { new Notice('Connect the photo drive to move files.'); return; }
    const settings = structuredClone(this.settings), errors: string[] = [];
    let moved = 0, checked = 0;
    const progress = () => { this.status = `Moving photos to Trash · ${checked} of ${ids.length} checked · ${moved} moved`; this.emit('status'); };
    this.busy = true; this.cancelled = false; progress();
    try {
      for (let i = 0; i < ids.length && !this.cancelled; i += 32) {
        const plan = await this.bridge.run<{ files: { id: number; paths: string[] }[]; errors: string[] }>('trash-plan', { settings, ids: ids.slice(i, i + 32) });
        errors.push(...plan.errors); checked += plan.errors.length;
        const files = [];
        for (const { id, paths } of plan.files) {
          if (this.cancelled) break;
          try {
            if (review && paths[0] !== review.path) throw new Error('Photo moved. Reopen the comparison.');
            await review?.verify();
            await trashPhotoFiles(paths);
            files.push({ id, path: paths[0] }); moved++;
          } catch (error) { errors.push(`${paths[0]}: ${String(error)}`); }
          checked++; progress();
        }
        if (files.length) {
          const result = await this.bridge.run<{ errors: string[] }>('trash-record', { settings, files });
          errors.push(...result.errors);
          if (!result.errors.length) review?.removed();
        }
      }
      this.catalog = await this.bridge.run<CatalogInfo>('catalog', { settings });
    } finally { this.busy = false; this.emit('catalog'); this.emit('status'); }
    this.status = `${moved} moved to Trash${this.cancelled ? ' · cancelled' : ''}${errors.length ? ' · ' + errors.length + ' warnings' : ''}`;
    this.emit('status'); new Notice(this.status);
    if (errors.length) new MessageModal(this, 'Trash results', [this.status, ...errors].join('\n\n')).open();
  }
  private async fileBatch(ids: number[], action: (id: number, connection: Settings) => Promise<unknown>, copiedTo?: string): Promise<void> {
    if (this.busy) { new Notice('Wait for the current operation to finish.'); return; }
    this.busy = true; this.cancelled = false; const connection = structuredClone(this.settings); const errors: string[] = []; let done = 0;
    try { for (const id of ids) { if (this.cancelled) break; this.status = `Updating files ${done + 1}/${ids.length}`; this.emit('status'); try { await action(id, connection); done++; } catch (error) { errors.push(`Photo ${id}: ${String(error)}`); } } }
    finally { this.busy = false; if (copiedTo) await this.refresh(copiedTo); else await this.openCatalog(); }
    new Notice(`${done} file operations completed. ${errors.length} failed.`, 9000);
    if (errors.length) new MessageModal(this, 'File operation results', errors.join('\n\n')).open();
  }
  async luckyBatch(): Promise<void> {
    const browser = this.activeBrowser, catalog = this.catalog?.key;
    if (!browser || !catalog || !browser.selected.size) { new Notice('Select photos first.'); return; }
    if (this.busy || this.scanning) return;
    if (browser.mode === 'preview') { browser.commitRecipe({ ...browser.recipe, auto: 100 }); this.emit('selection'); return; }
    this.settings.luckyUndo = {};
    for (const id of browser.selected) { this.settings.luckyUndo[`${catalog}:${id}`] = this.settings.recipes[`${catalog}:${id}`] ? structuredClone(this.settings.recipes[`${catalog}:${id}`]) : null; const recipe = structuredClone(this.settings.recipes[`${catalog}:${id}`] ?? freshRecipe()); recipe.auto = 100; this.settings.recipes[`${catalog}:${id}`] = recipe; }
    await this.save(); browser.refreshEditedThumbnails(); new Notice(`Automatic adjustment saved for ${browser.selected.size} photos. Save or export applies it to image pixels.`);
  }
  async undoLuckyBatch(): Promise<void> { for (const [key, recipe] of Object.entries(this.settings.luckyUndo ?? {})) { if (recipe) this.settings.recipes[key] = recipe; else delete this.settings.recipes[key]; } delete this.settings.luckyUndo; await this.save(); this.activeBrowser?.refreshEditedThumbnails(); new Notice('Restored recipes from before the last batch adjustment.'); }
  exportPhotos(): void { if (!this.online) { new Notice('Connect the photo drive to export.'); return; } if (this.busy || this.scanning) return; void (async () => { await this.activeBrowser?.flushRecipe(); new ExportPhotos(this).open(); })().catch(error => this.fail(error)); }
  availableTags(): string[] { return [...new Set([...(this.catalog?.tags ?? []), ...(this.settings.customTags[this.catalog?.key ?? ''] ?? [])])].sort((a, b) => a.localeCompare(b)); }
  tagPrompt(): void { new TagPrompt(this).open(); }
  deleteTags(tags: string[]): void { new DeleteTagsModal(this, tags).open(); }
  manageTag(tag: string, deleting: boolean): void { new ManageTagModal(this, tag, deleting).open(); }
  recipeKey(id: number): string { return `${this.catalog?.key}:${id}`; }
  async saveRecipe(id: number, recipe: Recipe, catalog = this.catalog?.key): Promise<void> { if (!catalog) return; this.settings.recipes[`${catalog}:${id}`] = structuredClone(recipe); await this.save(); }
  async createPhotoNote(photo: Photo): Promise<void> {
    const folder = 'Photo notes';
    if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
    const link = `obsidian://photo-workspace?catalog=${encodeURIComponent(this.catalog!.key)}&id=${photo.id}`;
    const filename = photo.name.replace(/[\\/:*?"<>|\[\]#^]/g, '-');
    const notePath = normalizePath(`${folder}/${filename} (${photo.id}).md`);
    let note = this.app.vault.getAbstractFileByPath(notePath);
    if (!note) note = await this.app.vault.create(notePath, `---\nphoto_catalog: ${JSON.stringify(this.catalog!.key)}\nphoto_id: ${photo.id}\n---\n\n# ${photo.name}\n\n[Open photo in Coherence Photo](${link})\n\n`);
    if (note instanceof TFile) await this.app.workspace.getLeaf('tab').openFile(note);
  }
}

class ConfirmAction extends Modal {
  constructor(plugin: PhotoWorkspace, private heading: string, private message: string, private actionLabel: string, private action: () => void) { super(plugin.app); }
  onOpen(): void {
    this.titleEl.setText(this.heading);
    const keyboardDelete = this.actionLabel !== 'Discard';
    this.contentEl.createEl('p', { text: this.message + (keyboardDelete ? ' Press Delete again to confirm, or Escape to cancel.' : '') });
    let confirmed = false;
    const confirm = () => { if (!confirmed) { confirmed = true; this.close(); this.action(); } };
    if (keyboardDelete) for (const key of ['Delete', 'Backspace']) this.scope.register([], key, event => {
      if (!event.repeat && !event.isComposing) confirm();
      return false;
    });
    new Setting(this.contentEl).addButton(b => b.setButtonText('Cancel').onClick(() => this.close()))
      .addButton(b => b.setButtonText(this.actionLabel).setWarning().onClick(confirm));
  }
}
class TagSuggestions extends AbstractInputSuggest<string> {
  constructor(private plugin: PhotoWorkspace, input: HTMLInputElement, private choose: (tag: string) => void) { super(plugin.app, input); this.limit = 30; }
  getSuggestions(query: string): string[] { const term = query.trim().toLocaleLowerCase(); return term ? this.plugin.availableTags().filter(tag => tag.toLocaleLowerCase().includes(term)) : []; }
  renderSuggestion(tag: string, el: HTMLElement): void { el.setText(tag); }
  selectSuggestion(tag: string): void { this.choose(tag); this.setValue(''); this.close(); }
}
export class TagPrompt extends Modal {
  private suggestions?: TagSuggestions;
  constructor(private plugin: PhotoWorkspace) { super(plugin.app); }
  onOpen(): void {
    const ids = [...(this.plugin.activeBrowser?.selected ?? [])], catalog = this.plugin.catalog?.key;
    const deferred = this.plugin.settings?.deferTags;
    this.titleEl.setText('Add tags'); this.contentEl.createEl('p', { text: deferred ? 'Type or choose tags and press Enter. Press Enter again with an empty field to queue them. Use Apply metadata in the photo toolbar to write the files.' : 'Type to find an existing tag, or enter new tags separated by commas. Select suggestions with the mouse or arrow keys and Enter. Press Enter to queue a tag. When the field is empty, press Enter again to save all queued tags. Export is not required.' });
    const input = this.contentEl.createEl('input', { type: 'text', cls: 'pw-tag-entry', placeholder: 'Search or create a tag…', attr: { 'aria-label': 'Search or create a tag' } });
    const queue = this.contentEl.createDiv('pw-tag-queue'), chosen = new Set<string>();
    const add = (value: string): boolean => { try { for (const tag of parsePhotoTags(value)) chosen.add(tag); input.value = ''; render(); return true; } catch (error) { this.plugin.fail(error); return false; } };
    const render = () => { queue.empty(); for (const tag of chosen) { const chip = queue.createEl('button', { text: tag + ' ×' }); chip.onclick = () => { chosen.delete(tag); render(); }; } };
    this.suggestions = new TagSuggestions(this.plugin, input, add);
    const apply = () => {
      if (!add(input.value) || !chosen.size) return;
      if (catalog !== this.plugin.catalog?.key) { new Notice('The collection changed. Reopen Add tags.'); return; }
      void this.plugin.apply({ addTags: [...chosen] }, ids); this.close();
    };
    // Capture the empty-field key before the suggestion popup can consume it.
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing || event.repeat) return;
      if (!input.value.trim()) { event.preventDefault(); event.stopImmediatePropagation(); apply(); }
    }, true);
    this.scope.register([], 'Enter', event => {
      if (event.isComposing || event.repeat) return false;
      if (input.value.trim()) { if (add(input.value)) this.suggestions?.close(); }
      else apply();
      return false;
    });
    new Setting(this.contentEl).addButton(b => b.setButtonText('Add typed tag').onClick(() => add(input.value))).addButton(b => b.setButtonText(deferred ? 'Queue tags' : 'Apply tags').setCta().onClick(apply));
    input.focus();
  }
  onClose(): void { this.suggestions?.close(); this.plugin.activeBrowser?.contentEl.focus(); }
}
class DeleteTagsModal extends Modal {
  constructor(private plugin: PhotoWorkspace, private tags: string[]) { super(plugin.app); }
  onOpen(): void {
    const catalog = this.plugin.catalog?.key;
    this.titleEl.setText(`Delete ${this.tags.length} selected tag${this.tags.length === 1 ? '' : 's'}`);
    this.contentEl.createEl('p', { text: 'Remove these tags from all matching photos in the connected collection. Photo files and unrelated tags are kept. Metadata Undo can restore successful writes.' });
    this.contentEl.createEl('p', { text: this.tags.join(', ') });
    let descendants = true;
    const confirmation = this.contentEl.createDiv();
    new Setting(this.contentEl).setName('Include subtags').addToggle(t => t.setValue(true).onChange(value => { descendants = value; confirmation.empty(); }));
    const review = new Setting(this.contentEl).addButton(b => b.setButtonText('Review affected photos').onClick(async () => {
      b.setDisabled(true); confirmation.empty(); const include = descendants;
      try {
        const ids = await this.plugin.bridge.run<number[]>('tag-ids', { tags: this.tags, descendants: include });
        if (catalog !== this.plugin.catalog?.key) throw new Error('Collection changed. Reopen this dialog.');
        if (include !== descendants) return;
        confirmation.createEl('p', { text: `${ids.length.toLocaleString()} distinct photos will be updated. Unavailable or unsupported files are reported individually.` });
        new Setting(confirmation).addButton(confirm => confirm.setButtonText(`Delete tags from ${ids.length.toLocaleString()} photos`).setWarning().onClick(() => {
          if (catalog !== this.plugin.catalog?.key || include !== descendants) { new Notice('Review the selection again.'); return; }
          if (ids.length) void this.plugin.apply({}, ids, { from: this.tags[0], fromTags: this.tags, to: null, descendants: include });
          else if (catalog) {
            this.plugin.settings.customTags[catalog] = (this.plugin.settings.customTags[catalog] ?? []).filter(tag => !this.tags.some(from => tag === from || (include && tag.startsWith(from + '/'))));
            void this.plugin.save(); this.plugin.emit('tags');
          }
          this.close();
        }));
      } catch (error) { this.plugin.fail(error); } finally { b.setDisabled(false); }
    }));
    review.settingEl.after(confirmation);
  }
}
class ManageTagModal extends Modal {
  constructor(private plugin: PhotoWorkspace, private tag: string, private deleting: boolean) { super(plugin.app); }
  onOpen(): void {
    this.titleEl.setText(this.deleting ? 'Delete tag from photos' : 'Rename tag');
    const catalog = this.plugin.catalog?.key;
    this.contentEl.createEl('p', { text: `Tag: ${this.tag}. This applies to the entire connected collection, including photos outside the current view. Photo files are kept. Metadata Undo can restore successful changes.` });
    let destination = this.tag, descendants = true;
    if (!this.deleting) new Setting(this.contentEl).setName('New full tag name').addText(t => t.setValue(destination).onChange(value => { destination = value.trim(); }));
    new Setting(this.contentEl).setName('Include subtags').setDesc('Rename preserves the hierarchy below this tag; delete removes those descendant tags as well.').addToggle(t => t.setValue(true).onChange(v => { descendants = v; }));
    const result = this.contentEl.createEl('p');
    new Setting(this.contentEl).addButton(b => b.setButtonText('Review affected photos').setCta().onClick(async () => {
      if (!this.deleting && (!destination || destination === this.tag || destination.split('/').some(p => !p.trim()) || /[|\n\r]/.test(destination))) { new Notice('Enter a different valid tag name.'); return; }
      b.setDisabled(true);
      try {
        const from = this.tag, to = this.deleting ? null : destination, include = descendants;
        const ids = await this.plugin.bridge.run<number[]>('tag-ids', { tag: from, descendants: include });
        if (catalog !== this.plugin.catalog?.key) throw new Error('Collection changed. Reopen this dialog.');
        result.setText(`${ids.length} photos will be updated${to ? ' to ' + to : ''}. Unsupported or unavailable files are reported and remain unchanged.`);
        new Setting(this.contentEl).addButton(confirm => confirm.setButtonText(this.deleting ? `Delete from ${ids.length} photos` : `Rename in ${ids.length} photos`).setWarning().onClick(() => {
          if (catalog !== this.plugin.catalog?.key) { new Notice('Collection changed. Reopen this dialog.'); return; }
          if (!ids.length) { const key = catalog!; this.plugin.settings.customTags[key] = (this.plugin.settings.customTags[key] ?? []).flatMap(tag => tag === from || (include && tag.startsWith(from + '/')) ? (to ? [to + tag.slice(from.length)] : []) : [tag]); void this.plugin.save(); this.plugin.emit('tags'); }
          else void this.plugin.apply({}, ids, { from, to, descendants: include });
          this.close();
        }));
      } catch (error) { this.plugin.fail(error); b.setDisabled(false); }
    }));
  }
}

export class TextPrompt extends Modal {
  constructor(private plugin: PhotoWorkspace, private heading: string, private description: string, private initial: string, private submit: (text: string) => void) { super(plugin.app); }
  onOpen(): void {
    this.titleEl.setText(this.heading); this.contentEl.createEl('p', { text: this.description });
    const input = this.contentEl.createEl('textarea', { cls: 'pw-prompt-input' }); input.value = this.initial; input.rows = 4;
    new Setting(this.contentEl).addButton(b => b.setButtonText('Cancel').onClick(() => this.close())).addButton(b => b.setButtonText('Apply').setCta().onClick(() => { this.submit(input.value); this.close(); }));
    input.focus();
  }
}
class MessageModal extends Modal {
  constructor(plugin: PhotoWorkspace, private heading: string, private message: string) { super(plugin.app); }
  onOpen(): void { this.titleEl.setText(this.heading); this.contentEl.createEl('pre', { cls: 'pw-message', text: this.message }); }
}
class ConnectionModal extends Modal {
  constructor(private plugin: PhotoWorkspace, private section?: HelpSection) { super(plugin.app); }
  onOpen(): void { this.titleEl.setText('Coherence Photo connection'); this.modalEl.addClass('pw-connection-modal'); renderSettings(this.contentEl, this.plugin);
    if (this.section) {
      const details = this.contentEl.querySelector<HTMLDetailsElement>(this.section === 'advanced' ? '.pw-advanced-settings' : '.pw-setup-help');
      if (details) { details.open = true; details.scrollIntoView({block:'start'}); }
    }
  }
}
class PhotoSettings extends PluginSettingTab {
  constructor(private plugin: PhotoWorkspace) { super(plugin.app, plugin); }
  display(): void { this.containerEl.empty(); renderSettings(this.containerEl, this.plugin); }
}

function renderSettings(el: HTMLElement, plugin: PhotoWorkspace): void {
  const settings = plugin.settings;
  setupHelp(el, plugin);
  new Setting(el).setName('Remember thumbnails on this computer')
    .setDesc('Keeps up to 256 MB of small previews per vault in Obsidian’s local storage for faster browsing. Turn off to clear them.')
    .addToggle(t => t.setValue(settings.cacheThumbnails).onChange(async enabled => {
      settings.cacheThumbnails = enabled;
      await plugin.save();
      if (!enabled) { delete settings.legacyThumbnails; await plugin.save(); }
      if (!enabled) await clearStoredThumbnails(plugin.bridge.dataDir).catch(error => plugin.fail(error));
    }));
  new Setting(el).setName('Include subfolders when browsing').setDesc('On: show the selected folder first, then its subfolders in alphabetical hierarchy order with dividers as you scroll. Off: show only photos directly in the selected folder. Photo sorting applies within each folder.').addToggle(t => t.setValue(settings.includeSubfolders).onChange(async value => { settings.includeSubfolders = value; await plugin.save(); const browser = plugin.activeBrowser; if (browser?.filters.folderAbsolute) { browser.filters.folderRecursive = value; browser.filters.groupFolders = value; await browser.reload(); plugin.emit('filters'); } }));
  el.createEl('p', { cls: 'pw-hint', text: 'Keyboard: ← / → moves through previews, 1–5 rates selected photos, and T opens Add tags in either view. Cmd/Ctrl+S saves edits to originals; Cmd/Ctrl+Z undoes adjustments. You can assign your own shortcuts in Obsidian Settings → Hotkeys; search for Coherence Photo.' });
  let folder = settings.photoFolder;
  const choose = async (path: string) => { await plugin.selectLibrary(path); el.empty(); renderSettings(el, plugin); };
  const recent = Object.keys(settings.libraryColors ?? {}).filter(path => path && path !== folder);
  if (recent.length) new Setting(el).setName('Switch library').addDropdown(d => {
    d.addOption('', 'Select a saved library…');
    for (const path of recent) d.addOption(path, path);
    d.onChange(path => { if (path) void choose(path); });
  });
  new Setting(el).setName('Photo folder').setDesc('Enter an absolute folder path, then choose Open. Scan once for a new library. Saved libraries open from the local catalog.')
    .addText(t => t.setValue(folder).onChange(value => { folder = value.trim(); }))
    .addButton(b => b.setButtonText('Open').onClick(() => choose(folder)))
    .addButton(b => b.setButtonText('Use this vault').onClick(async () => { const adapter = plugin.app.vault.adapter; if (adapter instanceof FileSystemAdapter) await choose(adapter.getBasePath()); }));
  new Setting(el).setName('Work offline').setDesc('Browse the local catalog and cached thumbnails without checking the original drive. Reconnect from the photo toolbar.')
    .addToggle(t => t.setValue(!!settings.workOffline).onChange(async enabled => { await plugin.workOffline(enabled); t.setValue(!!settings.workOffline); }));
  new Setting(el).setName('Watch selected folder').setDesc('Refresh direct files after filesystem changes while the grid is idle. Use Scan photos for other folders or changes while disconnected.')
    .addToggle(t => t.setValue(settings.watchFolders).onChange(async enabled => {
      settings.watchFolders = enabled; plugin.watchFolder(plugin.activeBrowser?.filters.folderAbsolute); await plugin.save();
    }));
  new Setting(el).setName('Python executable').setDesc('Leave blank to detect Python 3.').addText(t => t.setValue(settings.pythonPath).onChange(async v => { settings.pythonPath = v.trim(); await plugin.save(); }));
  new Setting(el).setName('ExifTool executable').setDesc('Leave blank to detect a separately installed ExifTool, or enter its full executable path.').addText(t => t.setValue(settings.exiftoolPath).onChange(async v => { settings.exiftoolPath = v.trim(); await plugin.save(); }));
  const scanSetting = new Setting(el).setName('Scan photos').setDesc('Reads image files and their existing tags, ratings, and properties into a local index. Finds new or changed photos and removes missing ones from the index. It does not change your photos. Large first scans can take a while; later scans reuse unchanged files.');
  const scanStatus = scanSetting.infoEl.createDiv({ cls: 'pw-scan-result', attr: { role: 'status', 'aria-live': 'polite' } });
  const errors = el.createEl('details', { cls: 'pw-scan-errors' });
  const updateStatus = () => {
    const result = plugin.scanResult?.key === plugin.connectionKey() ? plugin.scanResult : null;
    scanStatus.setText(plugin.scanning ? plugin.status : result?.text ?? 'Not yet verified');
    scanStatus.toggleClass('is-verified', !plugin.scanning && !!result?.verified);
    scanStatus.toggleClass('is-warning', !plugin.scanning && !!result && !result.verified);
    errors.empty(); errors.hidden = !result?.errors.length;
    if (result?.errors.length) { errors.createEl('summary', { text: 'Files that could not be read (first 20)' }); for (const error of result.errors) errors.createEl('p', { text: error }); }
  };
  scanSetting.addButton(b => {
    const update = () => { updateStatus(); b.setDisabled(plugin.scanning); b.setButtonText(plugin.scanning ? 'Scanning…' : 'Scan photos'); };
    b.setCta().onClick(async () => { await plugin.refresh(); update(); if (plugin.scanResult?.verified) new Notice(plugin.scanResult.text, 7000); });
    const unsubscribe = plugin.subscribe('status', update);
    const observer = new MutationObserver(() => { if (!scanStatus.isConnected) { unsubscribe(); observer.disconnect(); } });
    observer.observe(document.body, { childList: true, subtree: true }); plugin.register(() => { unsubscribe(); observer.disconnect(); });
    update();
  });
  new Setting(el).setName('Metadata writing').setHeading();
  new Setting(el).setName('Enable metadata writing').setDesc('Allow changes to photo files or sidecars. Each write is backed up locally for undo.').addToggle(t => t.setValue(settings.writesEnabled).onChange(async v => { settings.writesEnabled = v; await plugin.save(); }));
  new Setting(el).setName('Save tags in batches')
    .setDesc('Keep tag changes in this collection’s local index until you click Apply metadata in the photo toolbar. Ratings, labels, titles and captions still save immediately.')
    .addToggle(t => t.setValue(settings.deferTags).onChange(async enabled => {
      if (!enabled && (plugin.pendingFiles || plugin.savingDrafts)) {
        t.setValue(true);
        new Notice('Apply or discard pending tags before switching to immediate writes.');
        return;
      }
      settings.deferTags = enabled;
      await plugin.save();
    }));
  if (plugin.pendingFiles) new Setting(el).setName('Discard pending tags')
    .setDesc('Clear unwritten tag changes for this collection. Saved photo metadata and confirmed face names are kept.')
    .addButton(b => b.setButtonText('Discard…').onClick(() => {
      const key = plugin.catalog?.key;
      new ConfirmAction(plugin, 'Discard pending tags?', 'Clear unsaved tag edits for ' + plugin.pendingFiles.toLocaleString() + ' files?', 'Discard', () => {
        if (key === plugin.catalog?.key) void plugin.discardDrafts().then(() => { el.empty(); renderSettings(el, plugin); });
      }).open();
    }));
  new Setting(el).setName('Write destination').setDesc('Embedded writes update metadata inside the photo using ExifTool, preserving image pixels. Unsupported formats are reported; sidecars are never created automatically.').addDropdown(d => d.addOption('embedded', 'Inside image file (JPEG, PNG, TIFF, WebP)').addOption('sidecar', 'Separate XMP sidecar (optional)').setValue(settings.writeMode).onChange(async v => { settings.writeMode = v as Settings['writeMode']; await plugin.save(); el.empty(); renderSettings(el, plugin); }));
  if (settings.writeMode === 'sidecar') new Setting(el).setName('Sidecar filename').addDropdown(d => d.addOption('full', 'photo.jpg.xmp (full filename)').addOption('stem', 'photo.xmp (shared stem)').setValue(settings.sidecarNaming).onChange(async v => { settings.sidecarNaming = v as Settings['sidecarNaming']; await plugin.save(); }));
  el.createEl('p', { cls: 'pw-hint', text: settings.writeMode === 'embedded'
    ? 'Metadata is saved inside JPEG (.jpg, .jpeg), PNG, TIFF (.tif, .tiff), and WebP files. Local backups enable Undo. Existing sidecars are not removed; other applications may need to reread changed files.'
    : 'Metadata is saved in separate XMP files beside your photos. Keep these sidecars with the images when moving the collection.' });
  new Setting(el).setName('Edited exports').setHeading();
  new Setting(el).setName('Vault export folder').setDesc('Edited copies are saved here as sRGB PNG files. Original image files remain unchanged.').addText(t => t.setValue(settings.exportFolder).onChange(async v => { settings.exportFolder = v.trim() || 'Photo exports'; await plugin.save(); }));
  new Setting(el).addButton(b => b.setButtonText('Refresh workspace').onClick(() => { void plugin.refresh(); }));
  advancedSettings(el, plugin);
}

function setupHelp(el: HTMLElement, plugin: PhotoWorkspace): void {
  const help = el.createEl('details', { cls: 'pw-setup-help' }); help.open = !plugin.hasConnection();
  help.createEl('summary', { text: 'Getting started — what to install' });
  help.createEl('p', { text: 'Coherence Photo needs two free helpers: Python runs the local photo catalog, and ExifTool reads and changes photo metadata. They work on your computer; your photos are not uploaded.' });
  const step = (title: string, text: string, url: string, label: string) => { help.createEl('h4', { text: title }); help.createEl('p', { text }); help.createEl('a', { text: label, href: url, attr: { target: '_blank', rel: 'noopener noreferrer' } }); };
  step('1. Install Python', 'Visit Python’s download page and choose the current stable version for your computer (not a preview). On Mac, open the downloaded installer and follow its steps. On Windows, use the official installer/Install Manager and follow its setup prompts. On Linux, install Python 3 from your software manager. Restart Obsidian afterward. This plugin needs Python 3.10 or newer.', 'https://www.python.org/downloads/', 'Download Python');
  step('2. Install ExifTool', 'Mac: download the macOS package and run its installer. Windows: download and extract the Windows executable package, rename exiftool(-k).exe to exiftool.exe, and keep the exiftool_files folder beside it. Choose that executable below if it is not detected. Linux: install ExifTool from your software manager (often called libimage-exiftool-perl or perl-Image-ExifTool).', 'https://exiftool.org/install.html', 'ExifTool downloads and installation guide');
  help.createEl('h4', { text: '3. Choose your photo folder' });
  help.createEl('p', { text: 'Select “Use this vault” or enter a folder path and click Open. Click Scan photos for a new collection. Your existing files and folders stay where they are; no separate photo application or database is needed.' });
  help.createEl('p', { text: '4. Click Check helpers below. If both are found, connect or scan your photos. Enable Metadata writing when you are ready to assign tags and ratings. Embedded writing supports JPEG, PNG, TIFF, and WebP; other formats report an error and never silently create sidecars. Image editing exports a separate PNG copy.' });
  const status = help.createEl('p', { cls: 'pw-hint' });
  new Setting(help).setName('Check installed helpers').addButton(b => b.setButtonText('Check helpers').onClick(async () => { b.setDisabled(true); status.setText('Checking…'); try { const result = await plugin.bridge.run<Record<string, string>>('diagnostics'); status.setText(`Python ${result.python} found. ${result.exiftoolVersion ? 'ExifTool ' + result.exiftoolVersion + ' found.' : result.exiftoolError + ' Complete step 2, then try again.'}`); } catch (error) { status.setText(error instanceof Error ? error.message : String(error)); } finally { b.setDisabled(false); } }));
}
