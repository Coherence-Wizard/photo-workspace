import { folderTree as buildFolderTree } from './library';
import { FolderColorPicker } from './folder-colors';
import { IdentifyPeople } from './identify-people';
import { ItemView, WorkspaceLeaf, Notice, Setting, normalizePath, FileSystemAdapter, Menu, TFolder, TFile, setIcon } from 'obsidian';
import { extname, join, dirname, relative, basename, sep } from 'node:path';
import PhotoWorkspace, { TextPrompt } from './main';
import { Photo, Filters, Recipe, COLORS, PICKS, freshRecipe, rotateRecipe, toggleSelection, MetadataPatch, parsePhotoTags } from './types';
import { moveCrop, resizeCrop, drawCrop, fitCropRatio, type Handle } from './crop';
import { revealPhoto, openPhotoDefault, openPhotoWith } from './system';
import { hasEdits } from './encoding';
import { saveEdits, undoSavedEdits } from './save-edits';
import { ThumbnailCache, decodePhoto, renderPhoto, histogram, constrainCrop } from './image-engine';

export const VIEW_TYPES = { tags: 'photo-workspace-tags', filters: 'photo-workspace-filters', browser: 'photo-workspace-browser', inspector: 'photo-workspace-inspector' };
const colorHex = ['transparent', '#d86262', '#df994d', '#dec957', '#74b37a', '#6a9dd6', '#c580b5', '#9a9a9a', '#404040', '#f1f1f1'];

function button(parent: HTMLElement, text: string, action: () => void, title?: string): HTMLButtonElement {
  const b = parent.createEl('button', { text, attr: title ? { title, 'aria-label': title } : undefined }); b.addEventListener('click', action); return b;
}
function empty(parent: HTMLElement, title: string, text: string): void {
  const block = parent.createDiv('pw-empty'); block.createEl('strong', { text: title }); block.createEl('p', { text });
}

abstract class PhotoView extends ItemView {
  constructor(leaf: WorkspaceLeaf, readonly plugin: PhotoWorkspace) { super(leaf); }
  listen(type: string, callback: () => void): void { this.register(this.plugin.subscribe(type, callback)); }
  base(): void { this.contentEl.addClass('pw-view'); }
}

export class TagsView extends PhotoView {
  private search = '';
  private selectedTags = new Set<string>();
  private tagAnchor: string | null = null;
  private tagCatalog = '';
  private collapsed = new Set<string>();
  private foldersClosed = new Set<string>();
  private folderCatalog = '';
  private extraFolders = new Map<string, string[]>();
  private tagsAllClosed = false;
  private folderRows = new Map<string, HTMLElement>();
  private highlightedPath: string | null = null;
  private foldersAllClosed = true;
  getViewType(): string { return VIEW_TYPES.tags; }
  getDisplayText(): string { return 'Photo tags'; }
  getIcon(): string { return 'tags'; }
  async onOpen(): Promise<void> {
    this.base(); this.listen('directories', () => { this.extraFolders.clear(); this.render(); }); this.contentEl.addClass('pw-navigation'); this.listen('catalog', () => this.render()); this.listen('tags', () => this.render()); this.listen('selection', () => this.renderActions()); this.listen('status', () => this.renderActions());
    this.listen('filters', () => this.syncFolderHighlight());
    this.listen('browser-folder', () => this.syncFolderHighlight());
    this.listen('folder-colors', () => this.render());
    this.registerEvent(this.app.vault.on('create', file => { if (file instanceof TFolder || (file instanceof TFile && file.extension === 'md')) this.render(); }));
    this.registerEvent(this.app.vault.on('delete', file => { if (file instanceof TFolder || (file instanceof TFile && file.extension === 'md')) this.render(); }));
    this.registerEvent(this.app.vault.on('rename', file => { if (file instanceof TFolder || (file instanceof TFile && file.extension === 'md')) this.render(); }));
    this.render();
  }
  render(): void {
    const previousUpper = this.contentEl.querySelector<HTMLElement>('.pw-tags-section'), previousLower = this.contentEl.querySelector<HTMLElement>('.pw-folders-section');
    const upperScroll = previousUpper?.scrollTop ?? 0, lowerScroll = previousLower?.scrollTop ?? 0, upperHeight = previousUpper?.style.height;
    this.contentEl.empty();
    const upper = this.contentEl.createDiv('pw-tags-section');
    const head = upper.createDiv('pw-panel-head'); head.createEl('strong', { text: 'Photo tags' });
    const collapseTags = button(head, '', () => { this.tagsAllClosed = !this.tagsAllClosed; this.collapsed.clear(); if (this.tagsAllClosed) for (const tag of this.plugin.availableTags()) for (let i = 1; i <= tag.split('/').length; i++) this.collapsed.add(tag.split('/').slice(0, i).join('/')); this.render(); }, this.tagsAllClosed ? 'Expand all tags' : 'Collapse all tags');
    setIcon(collapseTags, this.tagsAllClosed ? 'unfold-vertical' : 'fold-vertical');
    button(head, '+', () => new TextPrompt(this.plugin, 'Create photo tags', 'Separate tags with commas, for example Art, Adventure, Places/Oregon/Coast. Tags are saved to photo metadata when assigned.', '', value => {
      let tags: string[]; try { tags = parsePhotoTags(value); } catch (error) { this.plugin.fail(error); return; }
      if (!tags.length || !this.plugin.catalog) return;
      const key = this.plugin.catalog.key;
      this.plugin.settings.customTags[key] = [...new Set([...(this.plugin.settings.customTags[key] ?? []), ...tags])];
      void this.plugin.save(); this.render();
    }).open(), 'Create tag');
    const search = upper.createEl('input', { type: 'search', placeholder: 'Find a tag…', cls: 'pw-search' }); search.value = this.search;
    const tree = upper.createDiv('pw-tag-tree');
    const renderTree = () => {
      tree.empty(); const catalog = this.plugin.catalog;
      if (!catalog) { empty(tree, 'Connect a collection', 'Choose a photo folder to see its tags.'); button(tree, 'Connect', () => this.plugin.openSettings()); return; }
      if (this.tagCatalog !== catalog.key) { this.selectedTags.clear(); this.tagAnchor = null; this.tagCatalog = catalog.key; }
      const all = button(tree, 'All photos', () => { if (this.plugin.activeBrowser) { this.selectedTags.clear(); this.plugin.activeBrowser.filters = { sort: this.plugin.activeBrowser.filters.sort, ascending: this.plugin.activeBrowser.filters.ascending }; renderTree(); void this.plugin.activeBrowser.reload(); } }); all.addClass('pw-tree-all');
      const paths = [...new Set([...catalog.tags, ...(this.plugin.settings.customTags[catalog.key] ?? [])])];
      const nodes = new Set<string>(); for (const tag of paths) { const parts = tag.split('/'); for (let i = 1; i <= parts.length; i++) nodes.add(parts.slice(0, i).join('/')); }
      const sorted = [...nodes].sort((a, b) => a.localeCompare(b));
      const parents = new Set(sorted.filter(tag => tag.includes('/')).map(tag => tag.slice(0, tag.lastIndexOf('/'))));
      const visible = sorted.filter(path => (!this.search || path.toLocaleLowerCase().includes(this.search.toLocaleLowerCase())) && (this.search || !path.split('/').slice(0, -1).some((_, i) => this.collapsed.has(path.split('/').slice(0, i + 1).join('/')))));
      for (const path of visible) {
        const parts = path.split('/'), depth = parts.length - 1;
        const hasChildren = parents.has(path);
        const row = tree.createDiv('pw-tag-row'); row.style.setProperty('--pw-depth', String(depth)); row.dataset.photoTag = path; row.dataset.catalog = catalog.key;
        if (hasChildren) button(row, this.collapsed.has(path) ? '›' : '⌄', () => { if (this.collapsed.has(path)) this.collapsed.delete(path); else this.collapsed.add(path); renderTree(); }, 'Expand or collapse tag').addClass('pw-tree-toggle');
        else row.createSpan({ cls: 'pw-tree-spacer' });
        const label = row.createEl('button', { text: parts.at(-1)!, cls: 'pw-tag-label', attr: { title: path, 'aria-pressed': String(this.selectedTags.has(path)) } });
        row.toggleClass('is-selected', this.selectedTags.has(path));
        label.addEventListener('click', event => {
          this.selectedTags = toggleSelection(this.selectedTags, visible, path, this.tagAnchor, event.shiftKey, event.metaKey || event.ctrlKey);
          if (!event.shiftKey) this.tagAnchor = path;
          if (!(event.shiftKey || event.metaKey || event.ctrlKey) && this.plugin.activeBrowser) {
            this.plugin.activeBrowser.filters = { sort: this.plugin.activeBrowser.filters.sort, ascending: this.plugin.activeBrowser.filters.ascending, tag: path };
            void this.plugin.activeBrowser.reload(); this.plugin.emit('filters');
          }
          renderTree();
        });
        row.createSpan({ cls: 'pw-tree-count', text: (catalog.tagCounts?.[path] ?? 0).toLocaleString(), attr: { title: 'Photos with this tag or its subtags' } });
        row.addEventListener('contextmenu', event => {
          event.preventDefault();
          if (!this.selectedTags.has(path)) { this.selectedTags = new Set([path]); this.tagAnchor = path; renderTree(); }
          const tags = [...this.selectedTags], menu = new Menu();
          if (tags.length === 1) menu.addItem(item => item.setTitle('Rename tag…').setIcon('pencil').onClick(() => this.plugin.manageTag(path, false)));
          menu.addItem(item => item.setTitle(tags.length > 1 ? `Delete ${tags.length} selected tags from photos…` : 'Delete tag from photos…').setIcon('trash-2').onClick(() => this.plugin.deleteTags(tags))).showAtMouseEvent(event);
        });
        row.addEventListener('dragover', event => {
          if (!event.dataTransfer?.types.includes('application/x-photo-workspace')) return;
          event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; row.addClass('pw-drop-target');
        });
        row.addEventListener('dragleave', () => row.removeClass('pw-drop-target'));
        row.addEventListener('drop', event => {
          event.preventDefault(); row.removeClass('pw-drop-target');
          try {
            const payload = JSON.parse(event.dataTransfer?.getData('application/x-photo-workspace') || '{}');
            if (payload.catalog !== catalog.key || !Array.isArray(payload.ids)) return;
            void this.plugin.apply({ addTags: [path] }, payload.ids.filter((id: unknown) => Number.isSafeInteger(id)));
          } catch { new Notice('The dragged selection could not be read.'); }
        });
      }
      if (!paths.length) tree.createEl('p', { cls: 'pw-hint', text: 'No photo tags yet. Use + to create a hierarchy.' });
    };
    search.addEventListener('input', () => { this.search = search.value; renderTree(); }); renderTree();
    const notes = upper.createEl('details', { cls: 'pw-note-tags' }); notes.createEl('summary', { text: 'Vault note tags' });
    notes.createEl('p', { cls: 'pw-hint', text: 'Note tags are separate from image metadata. Use “Create photo note” in the inspector to connect notes and photos.' });
    const noteTags = new Set<string>();
    for (const file of this.app.vault.getMarkdownFiles()) {
      const cache = this.app.metadataCache.getFileCache(file);
      for (const tag of cache?.tags ?? []) noteTags.add(tag.tag);
      const frontmatter = cache?.frontmatter?.tags;
      if (Array.isArray(frontmatter)) {
        for (const tag of frontmatter) if (typeof tag === 'string') noteTags.add('#' + tag.replace(/^#/, ''));
      } else if (typeof frontmatter === 'string') noteTags.add('#' + frontmatter.replace(/^#/, ''));
    }
    notes.createEl('p', { cls: 'pw-hint', text: [...noteTags].sort().join(' · ') || 'No vault note tags.' });
    const lower = this.contentEl.createDiv('pw-folders-section');
    const catalog = this.plugin.catalog;
    const root = catalog?.roots[0]?.path || this.plugin.settings.photoFolder;
    const changedLibrary = this.folderCatalog !== (catalog?.key ?? '');
    if (changedLibrary) {
      this.folderCatalog = catalog?.key ?? ''; this.extraFolders.clear(); this.foldersAllClosed = true;
    }
    const children = buildFolderTree(root, [...Object.keys(catalog?.folderCounts ?? {}), ...Array.from(this.extraFolders.values()).flat()]);
    if (changedLibrary) this.foldersClosed = new Set(children.keys());
    const discover = (path: string) => {
      if (!this.plugin.online || !catalog || this.extraFolders.has(path)) return;
      this.extraFolders.set(path, []);
      void this.plugin.directories(join(root, path)).then(entries => {
        if (this.plugin.catalog?.key !== catalog.key) return;
        this.extraFolders.set(path, entries);
        if (entries.length) this.render();
      }).catch(() => this.extraFolders.delete(path));
    };
    discover('');
    const folderHead = lower.createDiv('pw-panel-head'); folderHead.createEl('strong', { text: 'Photo folders' });
    const toggle = button(folderHead, '', () => { this.foldersAllClosed = !this.foldersAllClosed; this.foldersClosed = new Set(this.foldersAllClosed ? children.keys() : []); this.render(); }, this.foldersAllClosed ? 'Expand all folders' : 'Collapse all folders');
    setIcon(toggle, this.foldersAllClosed ? 'unfold-vertical' : 'fold-vertical');
    const folderTree = lower.createDiv('pw-folder-tree');
    const adapter = this.app.vault.adapter;
    const openFolder = async (path: string) => {
      if (!root) return;
      discover(path); this.plugin.watchFolder(join(root, path));
      if (!this.plugin.activeBrowser) await this.plugin.openWorkspace();
      const browser = this.plugin.activeBrowser;
      if (browser) { browser.filters = { sort: browser.filters.sort, ascending: browser.filters.ascending, folderAbsolute: join(root, path), folderRecursive: this.plugin.settings.includeSubfolders, groupFolders: this.plugin.settings.includeSubfolders }; await browser.reload(); await this.app.workspace.revealLeaf(browser.leaf); this.plugin.emit('filters'); }
    };
    const count = (row: HTMLElement, path: string) => {
      const absolute = adapter instanceof FileSystemAdapter ? join(root, path) : '';
      const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute;
      row.createSpan({ cls: 'pw-tree-count', text: (this.plugin.catalog?.folderCounts?.[key] ?? 0).toLocaleString(), attr: { title: 'Indexed photos in this folder and its subfolders' } });
    };
    this.folderRows.clear();
    const addFolder = (row: HTMLElement, path: string, name: string) => {
      this.folderRows.set(path, row);
      if (catalog && this.plugin.online) { row.dataset.catalog = catalog.key; row.dataset.photoFolder = join(root, path); }
      const entry = button(row, '', () => { void openFolder(path); }, path || name);
      entry.addClass('pw-folder-label');
      const icon = entry.createSpan({ cls: 'pw-folder-icon' });
      setIcon(icon, 'folder');
      const color = this.plugin.settings.folderColors['/' + path];
      if (color) icon.style.color = color;
      entry.createSpan({ text: name });
      count(row, path);
      row.addEventListener('contextmenu', event => {
        event.preventDefault();
        const menu = new Menu().addItem(i => i.setTitle('Change folder color…').setIcon('palette')
          .onClick(() => new FolderColorPicker(this.plugin, path, name).open()));
        if (this.plugin.online) {
          menu.addItem(i => i.setTitle(process.platform === 'darwin' ? 'Open in Finder' : 'Open folder').setIcon('folder-open')
            .onClick(() => openPhotoDefault(join(root, path)).catch(error => this.plugin.fail(error))));
          menu.addItem(i => i.setTitle('Refresh this folder only').onClick(() => this.plugin.refresh(join(root, path))));
          if (path) menu.addItem(i => i.setTitle('Rename folder…').setIcon('pencil').onClick(() => {
            const folder = adapter instanceof FileSystemAdapter && root === adapter.getBasePath() ? this.app.vault.getFolderByPath(path) : null;
            if (folder) this.plugin.renameFolder(folder); else this.plugin.renameExternal(path);
          }));
          menu.addItem(i => i.setTitle('Paste').setIcon('clipboard-paste')
            .setDisabled(!this.plugin.clipboard).onClick(() => this.plugin.pastePhotos(join(root, path))));
        }
        menu.showAtMouseEvent(event);
      });
    };
    addFolder(folderTree.createDiv('pw-folder-row'), '', root ? basename(root) || root : 'All photos');
    const walk = (parent: string, depth: number) => {
      for (const name of [...(children.get(parent) ?? [])].sort((a,b) => a.localeCompare(b))) {
        const path = parent ? parent + '/' + name : name;
        const row = folderTree.createDiv('pw-folder-row'); row.style.setProperty('--pw-depth', String(depth));
        const closed = this.foldersClosed.has(path);
        if (children.has(path)) {
          const toggle = button(row, '', () => {
            if (closed) { this.foldersClosed.delete(path); discover(path); } else this.foldersClosed.add(path);
            this.render();
          }, closed ? 'Expand folder' : 'Collapse folder');
          toggle.addClass('pw-tree-toggle'); setIcon(toggle, closed ? 'chevron-right' : 'chevron-down');
        } else row.createSpan({ cls: 'pw-tree-spacer' });
        addFolder(row, path, name);
        if (!closed) walk(path, depth + 1);
      }
    };
    walk('', 0);
    this.syncFolderHighlight(true);
    if (upperHeight) upper.style.height = upperHeight;
    upper.scrollTop = upperScroll; lower.scrollTop = lowerScroll; this.renderActions();
  }
  private syncFolderHighlight(redrawn = false): void {
    const absolute = this.plugin.activeBrowser?.filters.folderAbsolute;
    const adapter = this.app.vault.adapter;
    const path = absolute && adapter instanceof FileSystemAdapter
      ? relative(this.plugin.catalog?.roots[0]?.path || adapter.getBasePath(), absolute).split(sep).join('/')
      : null;
    const changed = path !== this.highlightedPath;
    if (!changed && !redrawn) return;
    const previous = this.highlightedPath === null ? null : this.folderRows.get(this.highlightedPath);
    previous?.removeClass('is-current');
    previous?.querySelector('button.pw-folder-label')?.removeAttribute('aria-current');
    this.highlightedPath = path;
    if (path === null) return;
    const row = this.folderRows.get(path);
    if (!row && changed && !path.startsWith('..')) {
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) this.foldersClosed.delete(parts.slice(0, i).join('/'));
      this.render();
      return;
    }
    row?.addClass('is-current');
    row?.querySelector('button.pw-folder-label')?.setAttribute('aria-current', 'location');
  }

  private renderActions(): void {
    this.contentEl.querySelector('.pw-library-actions')?.remove();
    const browser = this.plugin.activeBrowser;
    if (!browser || browser.mode !== 'preview') return;
    const actions = this.contentEl.createDiv('pw-library-actions');
    button(actions, 'Export copy', () => { void browser.exportCopy(); }).addClass('mod-cta');
    button(actions, 'Undo', () => { void browser.undoEdit(); });
    button(actions, 'Redo', () => browser.redoRecipe());
    actions.querySelectorAll('button').forEach(b => { b.disabled = this.plugin.busy; });
  }

}

export class FiltersView extends PhotoView {
  getViewType(): string { return VIEW_TYPES.filters; }
  getDisplayText(): string { return 'Photo filters'; }
  getIcon(): string { return 'list-filter'; }
  async onOpen(): Promise<void> { this.base(); this.listen('catalog', () => this.render()); this.listen('filters', () => this.render()); this.render(); }
  render(): void {
    this.contentEl.empty(); this.contentEl.createDiv('pw-panel-head').createEl('strong', { text: 'Photo filters' });
    const browser = this.plugin.activeBrowser;
    if (!browser) { empty(this.contentEl, 'Open a photo workspace', 'Filters apply to the active photo tab.'); return; }
    const filters = { ...browser.filters };
    const dropdown = (name: string, key: keyof Filters, options: [string, string][]) => new Setting(this.contentEl).setName(name).addDropdown(d => {
      for (const [value, label] of options) d.addOption(value, label);
      d.setValue(String(filters[key] ?? '')).onChange(value => { (filters as Record<string, unknown>)[key] = value; });
    });
    const text = (name: string, key: keyof Filters, type = 'text') => new Setting(this.contentEl).setName(name).addText(t => { t.inputEl.type = type; t.setValue(String(filters[key] ?? '')).onChange(v => { (filters as Record<string, unknown>)[key] = v; }); });
    dropdown('Collection', 'rootId', [['', 'All collections'], ...(this.plugin.catalog?.roots.map(r => [String(r.id), r.label] as [string, string]) ?? [])]);
    const albums = this.plugin.catalog?.albums ?? [];
    dropdown('Album / folder', 'albumId', [['', 'All albums'], ...albums.map(a => [String(a.id), a.path || '/'] as [string, string])]);
    text('Filename, title, caption', 'search');
    text('Photo tag', 'tag');
    new Setting(this.contentEl).setName('Include subtags').addToggle(t => t.setValue(filters.descendants !== false).onChange(v => { filters.descendants = v; }));
    dropdown('Minimum stars', 'rating', [['', 'Any rating'], ['0', '0+'], ['1', '1+'], ['2', '2+'], ['3', '3+'], ['4', '4+'], ['5', '5']]);
    new Setting(this.contentEl).setName('Exact rating').addToggle(t => t.setValue(filters.ratingAtLeast === false).onChange(v => { filters.ratingAtLeast = !v; }));
    dropdown('Color label', 'color', [['', 'Any color'], ...COLORS.map((v, i) => [String(i), v] as [string, string])]);
    dropdown('Pick label', 'pick', [['', 'Any pick'], ...PICKS.map((v, i) => [String(i), v] as [string, string])]);
    text('From date', 'dateFrom', 'date'); text('Through date', 'dateTo', 'date');
    text('Camera', 'camera'); text('Lens', 'lens'); text('Format', 'format');
    dropdown('Orientation', 'orientation', [['', 'Any orientation'], ['landscape', 'Landscape'], ['portrait', 'Portrait'], ['square', 'Square']]);
    dropdown('GPS', 'hasGps', [['', 'Any location'], ['yes', 'Has coordinates'], ['no', 'No coordinates']]);
    new Setting(this.contentEl).setName('Untagged only').addToggle(t => t.setValue(!!filters.untagged).onChange(v => { filters.untagged = v; }));
    const actions = this.contentEl.createDiv('pw-actions');
    button(actions, 'Apply filters', () => { browser.filters = filters; void browser.reload(); }).addClass('mod-cta');
    button(actions, 'Clear', () => { browser.filters = { sort: 'date' }; void browser.reload(); this.render(); });
    button(actions, 'Save filter', () => new TextPrompt(this.plugin, 'Save filter', 'Name this reusable filter.', '', name => {
      if (!name.trim()) return;
      this.plugin.settings.savedFilters.push({ name: name.trim(), filters: { ...filters, offset: 0 } }); void this.plugin.save(); this.render();
    }).open());
    if (this.plugin.settings.savedFilters.length) {
      this.contentEl.createEl('p', { cls: 'pw-eyebrow', text: 'Saved filters' });
      this.plugin.settings.savedFilters.forEach((saved, index) => {
        const row = this.contentEl.createDiv('pw-saved-filter');
        button(row, saved.name, () => { browser.filters = { ...saved.filters }; void browser.reload(); this.render(); });
        button(row, '×', () => { this.plugin.settings.savedFilters.splice(index, 1); void this.plugin.save(); this.render(); }, 'Remove saved filter');
      });
    }
  }
}

export class BrowserView extends PhotoView {
  filters: Filters = { sort: 'date', descendants: true };
  photos: Photo[] = [];
  selected = new Set<number>();
  current: Photo | null = null;
  recipe = freshRecipe();
  mode: 'grid' | 'preview' = 'grid';
  cropMode = false;
  cropDraft: Recipe['crop'] | null = null;
  embeddedPreview = false;
  private bitmap: ImageBitmap | null = null;
  private thumbnails!: ThumbnailCache;
  private observer: IntersectionObserver | null = null;
  private nearbyTiles = new Set<HTMLElement>();
  private pendingTiles = new Map<number, HTMLElement>();
  private nextBackgroundIndex = 0;
  private readingTiles = 0;
  private readingBackground = false;
  private grid!: HTMLElement;
  private preview!: HTMLElement;
  private footer!: HTMLElement;
  private toolbar!: HTMLElement;
  private hasMore = false;
  private loading = false;
  private pageObserver: IntersectionObserver | null = null;
  private navigating = false;
  private requestId = 0;
  private previewId = 0;
  private anchor: number | null = null;
  private scrollTop = 0;
  private history: Recipe[] = [];
  private future: Recipe[] = [];
  private zoom: number | 'fit' = 'fit';
  private recipeTimer: ReturnType<typeof setTimeout> | null = null;
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  private recipeCatalog = '';
  private cancelDrag: (() => void) | null = null;

  getViewType(): string { return VIEW_TYPES.browser; }
  getDisplayText(): string { return this.current && this.mode === 'preview' ? this.current.name : 'Photos'; }
  getIcon(): string { return 'images'; }
  getState(): Record<string, unknown> { return { filters: this.filters }; }
  async setState(state: { filters?: Filters }, result: { history: boolean }): Promise<void> { if (state.filters) this.filters = state.filters; await super.setState(state, result); if (this.grid) await this.reload(); }
  async onOpen(): Promise<void> {
    this.base(); this.contentEl.addClass('pw-browser'); this.contentEl.tabIndex = 0;
    this.thumbnails = new ThumbnailCache(this.plugin.bridge, photo => this.plugin.settings.recipes[this.plugin.recipeKey(photo.id)], () => this.plugin.settings.cacheThumbnails);
    this.plugin.activeBrowser = this; this.plugin.emit('filters');
    this.toolbar = this.contentEl.createDiv('pw-toolbar');
    this.grid = this.contentEl.createDiv('pw-grid'); this.grid.setAttribute('role', 'listbox'); this.grid.setAttribute('aria-multiselectable', 'true'); this.grid.setAttribute('aria-label', 'Photo thumbnails');
    this.preview = this.contentEl.createDiv('pw-preview'); this.preview.hidden = true;
    this.footer = this.contentEl.createDiv('pw-footer');
    this.listen('drafts', () => this.renderPendingTags());
    this.listen('tags', () => this.renderPendingTags());
    this.listen('drive', () => { if (this.mode === 'grid') void this.reload(true); else this.renderFooter(); });
    this.listen('catalog', () => { void this.reload(); }); this.listen('status', () => { this.renderFooter(); this.renderPendingTags(); });
    this.registerDomEvent(this.contentEl.ownerDocument, 'keydown', event => {
      const target = event.target as HTMLElement;
      if (this.plugin.activeBrowser !== this || !target.closest('.pw-view') || target.closest('.modal-container') || event.altKey || !(event.ctrlKey || event.metaKey)) return;
      if (target.closest('textarea,[contenteditable=true],input:not([type=range]):not([type=checkbox])')) return;
      const key = event.key.toLowerCase();
      if (key !== 's' && key !== 'z') return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (event.repeat || this.plugin.busy || this.plugin.scanning) return;
      if (key === 's') void this.saveEdits();
      else if (event.shiftKey) this.redoRecipe(); else void this.undoEdit();
    }, { capture: true });
    this.registerDomEvent(this.contentEl, 'keydown', event => {
      if (this.plugin.busy || this.plugin.scanning || event.defaultPrevented || (event.target as HTMLElement).closest('input,textarea,select,[contenteditable]:not([contenteditable=false])') || event.altKey) return;
      if ((event.key === 'Delete' || event.key === 'Backspace') && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.isComposing && this.selected.size) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) this.plugin.deletePhotos([...this.selected]);
        return;
      }
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.repeat && /^[1-5]$/.test(event.key)) { event.preventDefault(); void this.plugin.apply({ rating: Number(event.key) }); return; }
      if (!event.metaKey && !event.ctrlKey && !event.repeat && event.key.toLowerCase() === 't') { event.preventDefault(); this.plugin.tagPrompt(); return; }
      if (this.cropMode && (event.key === 'Escape' || event.key === 'Enter')) { event.preventDefault(); this.finishCrop(event.key === 'Enter'); return; }
      if (event.key === 'Escape' && this.mode === 'preview') { event.preventDefault(); this.showGrid(); }
      if (event.key === 'Enter' && this.mode === 'grid') { const photo = this.photos.find(p => p.id === [...this.selected][0]); if (photo) void this.openPhoto(photo); }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a' && this.mode === 'grid') { event.preventDefault(); this.selected = new Set(this.photos.map(p => p.id)); this.selectionChanged(); }
      if (!event.metaKey && !event.ctrlKey && ['ArrowLeft', 'ArrowRight', ...(this.mode === 'grid' ? ['ArrowUp', 'ArrowDown'] : [])].includes(event.key)) {
        event.preventDefault();
        const tiles = [...this.grid.querySelectorAll<HTMLElement>('.pw-tile')];
        const columns = Math.max(1, tiles.filter(tile => tile.offsetTop === tiles[0]?.offsetTop).length);
        const delta = event.key === 'ArrowUp' ? -columns : event.key === 'ArrowDown' ? columns : event.key === 'ArrowLeft' ? -1 : 1;
        void this.navigate(delta, event.shiftKey);
      }
    });
    this.renderToolbar(); this.renderFooter(); if (this.plugin.catalog) await this.reload(); else empty(this.grid, 'Your photos, connected', 'Open connection settings to choose a photo folder.');
  }
  async onClose(): Promise<void> {
    this.pageObserver?.disconnect(); this.requestId++; this.previewId++; this.cancelDrag?.(); this.resetThumbnailQueue(); this.thumbnails.dispose(); this.bitmap?.close();
    if (this.recipeTimer) clearTimeout(this.recipeTimer); if (this.renderTimer) clearTimeout(this.renderTimer);
    if (this.current && this.mode === 'preview') await this.plugin.saveRecipe(this.current.id, this.recipe, this.recipeCatalog);
    if (this.plugin.activeBrowser === this) { this.plugin.watchFolder(); this.plugin.activeBrowser = null; this.plugin.emit('browser-folder'); }
  }
  renderToolbar(): void {
    this.toolbar.empty();
    if (this.mode === 'preview') {
      button(this.toolbar, '← Grid', () => this.showGrid());
      button(this.toolbar, '‹', () => this.navigate(-1), 'Previous photo'); button(this.toolbar, '›', () => this.navigate(1), 'Next photo');
      this.toolbar.createSpan({ cls: 'pw-photo-name', text: this.current?.name ?? '' });
      const zoom = this.toolbar.createEl('input', { type: 'range', cls: 'pw-zoom-slider', attr: { min: '10', max: '400', step: '5', 'aria-label': 'Preview zoom' } });
      const zoomLabel = this.toolbar.createSpan({ cls: 'pw-zoom-label' });
      const syncZoom = () => { zoom.value = String(this.zoom === 'fit' ? 100 : this.zoom * 100); zoomLabel.setText(this.zoom === 'fit' ? 'Fit' : Math.round(this.zoom * 100) + '%'); };
      zoom.addEventListener('input', () => { this.setZoom(Number(zoom.value) / 100); syncZoom(); });
      button(this.toolbar, 'Fit', () => { this.setZoom('fit'); syncZoom(); });
      button(this.toolbar, '100%', () => { this.setZoom(1); syncZoom(); }); syncZoom();
      button(this.toolbar, 'Rotate', () => { void this.rotateSelected(); });
      const compare = button(this.toolbar, 'Before', () => {}, 'Hold to view the original');
      compare.addEventListener('pointerdown', () => this.renderPreview(true)); compare.addEventListener('pointerup', () => this.renderPreview()); compare.addEventListener('pointerleave', () => this.renderPreview());
      button(this.toolbar, 'Lucky', () => { this.commitRecipe({ ...this.recipe, auto: 100 }); this.plugin.emit('selection'); }, 'Apply automatic levels');
    } else {
      if (this.filters.semantic) {
        this.toolbar.createSpan({text: 'Results for “' + this.filters.semantic.query + '”'});
        button(this.toolbar, 'Clear search', () => {
          delete this.filters.semantic; void this.reload(); this.plugin.emit('filters');
        });
      }
      button(this.toolbar, 'Connect', () => this.plugin.openSettings());
      button(this.toolbar, 'Refresh', () => { void this.plugin.refresh(this.filters.folderAbsolute); }, this.filters.folderAbsolute ? 'Refresh direct photos in this folder' : 'Scan the entire library').disabled = !this.plugin.online;
      if (this.plugin.catalog && !this.plugin.online) button(this.toolbar, 'Offline · Reconnect', () => { void this.plugin.workOffline(false); });
      const search = this.toolbar.createEl('input', { type: 'search', placeholder: 'Search photos…', cls: 'pw-toolbar-search' }); search.value = this.filters.search ?? '';
      let searchTimer: ReturnType<typeof setTimeout>; search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { this.filters.search = search.value; void this.reload(); }, 350); });
      const sort = this.toolbar.createEl('select', { attr: { 'aria-label': 'Sort photos' } });
      for (const [value, text] of [['date', 'Capture date'], ['name', 'Filename'], ['rating', 'Rating'], ['color', 'Color label'], ['pick', 'Pick label'], ['size', 'File size']]) sort.createEl('option', { value, text });
      if (this.filters.semantic) sort.createEl('option', {value: 'relevance', text: 'Relevance'});
      sort.value = this.filters.sort ?? (this.filters.semantic ? 'relevance' : 'date');
      sort.addEventListener('change', () => { this.filters.sort = sort.value === 'relevance' ? undefined : sort.value; void this.reload(); });
      button(this.toolbar, this.filters.ascending ? '↑' : '↓', () => { this.filters.ascending = !this.filters.ascending; void this.reload(); this.renderToolbar(); }, 'Reverse sort order');
      const size = this.toolbar.createEl('input', { type: 'range', attr: { min: '100', max: '360', step: '10', 'aria-label': 'Thumbnail size', title: 'Thumbnail size' } });
      size.value = String(this.plugin.settings.thumbnailSize); size.addEventListener('input', () => { this.plugin.settings.thumbnailSize = Number(size.value); this.grid.style.setProperty('--pw-thumbnail-size', size.value + 'px'); }); size.addEventListener('change', () => { void this.plugin.save(); });
      button(this.toolbar, 'Export photos…', () => this.plugin.exportPhotos());
      button(this.toolbar, 'I’m Feeling Lucky', () => { void this.plugin.luckyBatch().then(() => this.renderToolbar()); });
      if (this.plugin.settings.luckyUndo) button(this.toolbar, 'Undo batch adjustment', () => { void this.plugin.undoLuckyBatch(); this.renderToolbar(); });
      button(this.toolbar, 'Tag selection', () => this.plugin.tagPrompt()); button(this.toolbar, 'Undo metadata', () => { void this.plugin.undo(); });
    }
    this.renderPendingTags();
  }
  private renderPendingTags(): void {
    this.toolbar.querySelector('.pw-tag-batch')?.remove();
    const count = this.plugin.pendingFiles;
    if (!count && !this.plugin.savingDrafts) return;
    const group = this.toolbar.createDiv('pw-tag-batch');
    group.createSpan({text: this.plugin.savingDrafts ? 'Queueing tags…' :
      count.toLocaleString() + (count === 1 ? ' file pending' : ' files pending'), attr: {role: 'status'}});
    const apply = button(group, 'Apply metadata', () => { void this.plugin.applyDrafts(); });
    apply.addClass('mod-cta');
    apply.disabled = !this.plugin.online || this.plugin.savingDrafts || this.plugin.applyingDrafts || this.plugin.scanning;
  }
  renderFooter(): void {
    this.footer.empty(); this.footer.createSpan({ text: this.mode === 'grid' ? `${this.photos.length.toLocaleString()} loaded · ${this.selected.size} selected${this.filters.tag ? ' · ' + this.filters.tag : ''}${this.filters.folderAbsolute ? ' · ' + this.filters.folderAbsolute : ''}` : this.embeddedPreview ? 'Embedded preview · export disabled for RAW preview' : 'Cmd/Ctrl+S saves edits to this file · Cmd/Ctrl+Z undoes' });
    this.footer.createSpan({ cls: 'pw-status', text: (this.plugin.catalog && !this.plugin.online ? 'Offline · ' : '') + this.plugin.status });
    if (this.plugin.busy) button(this.footer, 'Cancel batch', () => { this.plugin.cancelled = true; });
  }
  async reload(preserveSelection = false): Promise<void> {
    if (this.plugin.activeBrowser === this) this.plugin.emit('browser-folder');
    if (this.plugin.busy) return;
    this.pageObserver?.disconnect();
    this.cancelDrag?.();
    const restoreFocus = this.contentEl.contains(this.contentEl.ownerDocument.activeElement);
    const previousSelection = preserveSelection ? new Set(this.selected) : new Set<number>();
    const previousScroll = preserveSelection ? this.grid.scrollTop : 0;
    if (this.current && this.mode === 'preview') await this.plugin.saveRecipe(this.current.id, this.recipe, this.recipeCatalog);
    const token = ++this.requestId;
    this.resetThumbnailQueue(); this.photos = []; this.selected.clear(); this.current = null; this.mode = 'grid';
    this.previewId++; this.bitmap?.close(); this.bitmap = null; this.preview.hidden = true; this.grid.hidden = false; this.grid.empty();
    this.renderToolbar(); this.loading = false; this.hasMore = false; this.plugin.emit('selection');
    if (!this.plugin.catalog) { empty(this.grid, 'Connect a collection', 'Choose a photo folder in settings.'); this.renderFooter(); return; }
    this.grid.createDiv({ cls: 'pw-loading', text: 'Loading photos…' });
    await this.loadMore(token, true);
    if (preserveSelection && token === this.requestId) {
      this.selected = new Set(this.photos.filter(p => previousSelection.has(p.id)).map(p => p.id));
      this.current = this.photos.find(p => this.selected.has(p.id)) ?? null;
      this.grid.scrollTop = previousScroll; this.selectionChanged();
      if (restoreFocus) this.contentEl.focus({ preventScroll: true });
    }
  }
  private async loadMore(token = this.requestId, first = false): Promise<void> {
    if (this.loading) return; this.loading = true;
    const next = this.grid.querySelector<HTMLButtonElement>('.pw-load-more');
    if (next) { next.disabled = true; next.setText('Loading next 120 photos…'); }
    try {
      // A visible photo may no longer match its filter after tagging. Continue past
      // the displayed IDs so it doesn't displace an unseen match on the next page.
      const page = await this.plugin.bridge.run<{ photos: Photo[]; hasMore: boolean }>('query', {
        filters: { ...this.filters, offset: 0, limit: 120 }, excludeIds: this.photos.map(photo => photo.id),
      });
      if (token !== this.requestId) return;
      if (first) this.grid.empty();
      this.photos.push(...page.photos); this.hasMore = page.hasMore;
      this.renderGrid(first);
      if (!this.photos.length) empty(this.grid, 'No matching photos', 'Adjust the filters or choose another collection.');
      this.renderFooter();
    } catch (error) {
      if (token === this.requestId) {
        if (next?.isConnected) { next.disabled = false; next.setText('Retry loading photos'); }
        else { this.grid.empty(); empty(this.grid, 'Could not load photos', String(error)); }
        this.plugin.fail(error);
      }
    } finally { if (token === this.requestId) this.loading = false; }
  }
  private observeNextPage(): void {
    this.pageObserver?.disconnect();
    const next = this.grid.querySelector('.pw-load-more');
    if (!next || this.mode !== 'grid') return;
    this.pageObserver = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting) && !this.loading && this.mode === 'grid') void this.loadMore(); }, { root: this.grid, rootMargin: '0px 0px 900px 0px' });
    this.pageObserver.observe(next);
    // Fetch one page ahead as the user reaches the last loaded page.
    const lastPageStart = this.grid.querySelector(`.pw-tile[data-index="${this.photos.length - 120}"]`);
    if (lastPageStart) this.pageObserver.observe(lastPageStart);
  }
  onResize(): void {
    super.onResize();
    if (this.grid) this.loadVisibleThumbnails();
  }
  private resetThumbnailQueue(): void {
    this.observer?.disconnect();
    this.nearbyTiles.clear();
    this.pendingTiles.clear();
    this.nextBackgroundIndex = 0;
  }
  private loadVisibleThumbnails(): void {
    if (this.mode !== 'grid' || !this.pendingTiles.size || this.readingTiles >= 3) return;
    const bounds = this.grid.getBoundingClientRect();
    if (!bounds.height || !bounds.width) return;
    const nearby = [...this.nearbyTiles].map(tile => {
      const rect = tile.getBoundingClientRect();
      return { tile, distance: Math.max(0, bounds.top - rect.bottom, rect.top - bounds.bottom) };
    }).filter(entry => entry.distance <= 250).sort((a, b) => a.distance - b.distance);
    while (this.readingTiles < 3 && this.pendingTiles.size) {
      let tile = nearby.shift()?.tile;
      const background = !tile;
      if (!tile) {
        // One offscreen read leaves two slots free when the user scrolls.
        if (this.readingBackground) break;
        while (this.nextBackgroundIndex < this.photos.length && !this.pendingTiles.has(this.nextBackgroundIndex)) this.nextBackgroundIndex++;
        tile = this.pendingTiles.get(this.nextBackgroundIndex) ?? this.pendingTiles.values().next().value;
      }
      if (!tile) break;
      const index = Number(tile.dataset.index);
      this.pendingTiles.delete(index);
      this.nearbyTiles.delete(tile);
      this.observer?.unobserve(tile);
      const photo = this.photos[index];
      if (!tile.isConnected || !photo) continue;
      this.readingTiles++;
      if (background) this.readingBackground = true;
      void this.thumbnails.get(photo).then(url => {
        if (!tile.isConnected) return;
        const img = tile.querySelector('img');
        if (img) { img.src = url; img.alt = photo.name; }
        tile.querySelector('.pw-thumb-placeholder')?.remove();
      }).catch(error => {
        const hint = tile.querySelector<HTMLElement>('.pw-thumb-placeholder');
        if (hint && tile.isConnected) { hint.textContent = this.plugin.online ? 'Preview unavailable' : 'Not cached'; hint.title = String(error); }
      }).finally(() => {
        this.readingTiles--;
        if (background) this.readingBackground = false;
        this.loadVisibleThumbnails();
      });
    }
  }
  private renderGrid(reset = false): void {
    this.grid.style.setProperty('--pw-thumbnail-size', this.plugin.settings.thumbnailSize + 'px');
    if (reset) { this.resetThumbnailQueue(); this.grid.empty(); }
    this.grid.querySelector('.pw-load-more')?.remove();
    if (!this.observer) this.observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const tile = entry.target as HTMLElement;
        const index = Number(tile.dataset.index);
        if (this.pendingTiles.get(index) !== tile) continue;
        if (entry.isIntersecting) {
          this.nearbyTiles.add(tile);
          this.nextBackgroundIndex = index;
        } else this.nearbyTiles.delete(tile);
      }
      this.loadVisibleThumbnails();
    }, { root: this.grid, rootMargin: '250px 0px' });
    const existing = new Set([...this.grid.querySelectorAll<HTMLElement>('.pw-tile')].map(el => Number(el.dataset.id)));
    let previousFolder: string | undefined;
    for (const [index, photo] of this.photos.entries()) {
      const folder = photo.path ? dirname(photo.path) : photo.relativePath;
      const beginsFolder = folder !== previousFolder; previousFolder = folder;
      if (existing.has(photo.id)) continue;
      if (this.filters.folderAbsolute && this.filters.groupFolders && beginsFolder) {
        const rel = relative(this.filters.folderAbsolute, folder);
        this.grid.createEl('h3', { cls: 'pw-folder-divider', text: rel || basename(this.filters.folderAbsolute), attr: { title: folder } });
      }
      const tile = this.grid.createDiv('pw-tile'); tile.dataset.id = String(photo.id); tile.dataset.index = String(index); tile.tabIndex = 0; tile.draggable = false;
      tile.setAttribute('role', 'option'); tile.setAttribute('aria-selected', String(this.selected.has(photo.id))); tile.setAttribute('aria-label', photo.name);
      const image = tile.createDiv('pw-thumb'); image.createEl('img', { attr: { alt: '', draggable: 'false' } }); image.createSpan({ cls: 'pw-thumb-placeholder', text: 'Loading…' });
      tile.createDiv({ cls: 'pw-tile-name', text: photo.name });
      const badges = tile.createDiv('pw-badges'); badges.createSpan({ cls: 'pw-stars', text: photo.rating > 0 ? '★'.repeat(Math.min(5, photo.rating)) : 'Unrated' });
      if (photo.color) { const dot = badges.createSpan({ cls: 'pw-color-dot', attr: { title: COLORS[photo.color] } }); dot.style.setProperty('--pw-label-color', colorHex[photo.color]); }
      if (photo.pick) badges.createSpan({ text: PICKS[photo.pick] });
      if (photo.pending) badges.createSpan({ text: '↻', attr: { title: 'Metadata saved to file' } });
      let suppressClick = false;
      tile.addEventListener('click', event => { if (suppressClick) { suppressClick = false; return; } this.selected = toggleSelection(this.selected, this.photos.map(p => p.id), photo.id, this.anchor, event.shiftKey, event.metaKey || event.ctrlKey); if (!event.shiftKey) this.anchor = photo.id; this.current = this.selected.has(photo.id) ? photo : this.photos.find(p => this.selected.has(p.id)) ?? null; this.selectionChanged(); });
      tile.addEventListener('contextmenu', event => { if (!this.selected.has(photo.id)) { this.selected = new Set([photo.id]); this.current = photo; this.selectionChanged(); } this.photoMenu(event, photo); });
      tile.addEventListener('dblclick', () => { void this.openPhoto(photo); });
      // Pointer capture keeps a batch together across panes and supports precise pen/trackpad drags.
      let origin: { x: number; y: number; pointer: number } | null = null;
      let ghost: HTMLElement | null = null;
      let target: HTMLElement | null = null;
      const cleanup = () => {
        ghost?.remove(); ghost = null; target?.removeClass('pw-drop-target'); target = null;
        if (origin && tile.hasPointerCapture(origin.pointer)) tile.releasePointerCapture(origin.pointer);
        tile.ownerDocument.removeEventListener('pointermove', move, true);
        tile.ownerDocument.removeEventListener('pointerup', finish, true);
        tile.ownerDocument.removeEventListener('mouseup', finish, true);
        tile.ownerDocument.removeEventListener('pointercancel', cleanup, true);
        origin = null; this.cancelDrag = null;
      };
      tile.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        this.cancelDrag?.(); origin = { x: event.clientX, y: event.clientY, pointer: event.pointerId }; this.cancelDrag = cleanup;
        tile.setPointerCapture(event.pointerId);
        tile.ownerDocument.addEventListener('pointermove', move, true);
        tile.ownerDocument.addEventListener('pointerup', finish, true);
        tile.ownerDocument.addEventListener('mouseup', finish, true);
        tile.ownerDocument.addEventListener('pointercancel', cleanup, true);
      });
      const move = (event: PointerEvent) => {
        if (!origin || Math.hypot(event.clientX - origin.x, event.clientY - origin.y) < 6) return;
        if (!ghost) {
          if (!this.selected.has(photo.id)) { this.selected = new Set([photo.id]); this.current = photo; this.selectionChanged(); }
          ghost = tile.ownerDocument.body.createDiv({ cls: 'pw-drag-ghost', text: `${this.selected.size} photo${this.selected.size === 1 ? '' : 's'}` });
        }
        ghost.style.left = event.clientX + 14 + 'px'; ghost.style.top = event.clientY + 14 + 'px';
        target?.removeClass('pw-drop-target');
        target = tile.ownerDocument.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.pw-tag-row, .pw-folder-row') ?? null;
        if (target && target.dataset.catalog === this.plugin.catalog?.key) { target.addClass('pw-drop-target'); ghost.setText(target.dataset.photoFolder ? 'Move photos here…' : `Add ${this.selected.size} photos to ${target.dataset.photoTag}`); }
      };
      const finish = (event: MouseEvent) => {
        const moved = origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) >= 6;
        if (moved) {
          const destination = tile.ownerDocument.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('.pw-tag-row, .pw-folder-row');
          if (!this.selected.has(photo.id)) { this.selected = new Set([photo.id]); this.current = photo; this.selectionChanged(); }
          if (destination && destination.dataset.catalog === this.plugin.catalog?.key && destination.dataset.photoTag) void this.plugin.apply({ addTags: [destination.dataset.photoTag] }, [...this.selected]);
          if (destination?.dataset.photoFolder && destination.dataset.catalog === this.plugin.catalog?.key) {
            this.plugin.copyPhotos([...this.selected], true); this.plugin.pastePhotos(destination.dataset.photoFolder);
          }
          suppressClick = true;
        }
        cleanup();
      };
      tile.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); void this.openPhoto(photo); }
        if (event.key === ' ') { event.preventDefault(); event.stopPropagation(); this.selected = toggleSelection(this.selected, this.photos.map(p => p.id), photo.id, this.anchor, event.shiftKey, event.metaKey || event.ctrlKey); this.current = photo; this.selectionChanged(); }
      });
      this.pendingTiles.set(index, tile);
      this.observer.observe(tile);
    }
    if (this.hasMore) button(this.grid, 'Load next 120 photos', () => { void this.loadMore(); }).addClass('pw-load-more');
    this.selectionChanged(false);
    this.observeNextPage();
    // Obsidian can defer intersection notifications while its window is in the background.
    this.loadVisibleThumbnails();
  }
  refreshEditedThumbnails(): void { if (this.mode !== 'grid') return; const scroll = this.grid.scrollTop; this.renderGrid(true); this.grid.scrollTop = scroll; }
  selectionChanged(emit = true): void {
    this.grid.querySelectorAll<HTMLElement>('.pw-tile').forEach(tile => { const selected = this.selected.has(Number(tile.dataset.id)); tile.toggleClass('is-selected', selected); tile.setAttribute('aria-selected', String(selected)); });
    this.renderFooter(); if (emit) this.plugin.emit('selection');
  }
  updatePhoto(id: number, patch: MetadataPatch & { tags: string[] }): void {
    const photo = this.photos.find(p => p.id === id); if (photo) Object.assign(photo, patch, { pending: true });
    if (this.current?.id === id) Object.assign(this.current, patch, { pending: true });
    const tile = this.grid.querySelector<HTMLElement>(`.pw-tile[data-id="${id}"]`);
    if (tile && photo) {
      const badges = tile.querySelector<HTMLElement>('.pw-badges');
      if (badges) { badges.empty(); badges.createSpan({ text: photo.rating > 0 ? '★'.repeat(Math.min(5, photo.rating)) : 'Unrated' }); if (photo.color) badges.createSpan({ text: COLORS[photo.color] }); if (photo.pick) badges.createSpan({ text: PICKS[photo.pick] }); badges.createSpan({ text: '↻', attr: { title: 'Metadata saved to file' } }); }
    }
  }
  async openPhoto(photo: Photo): Promise<void> {
    if (!this.plugin.online) { new Notice('Connect the photo drive to open the original.'); return; }
    if (this.plugin.busy) return;
    if (this.recipeTimer) { clearTimeout(this.recipeTimer); this.recipeTimer = null; }
    if (this.current && this.mode === 'preview') await this.plugin.saveRecipe(this.current.id, this.recipe, this.recipeCatalog);
    const token = ++this.previewId;
    if (this.mode === 'grid') this.scrollTop = this.grid.scrollTop;
    this.mode = 'preview'; this.pageObserver?.disconnect(); this.contentEl.focus({ preventScroll: true }); this.current = photo; this.selected = new Set([photo.id]); this.grid.hidden = true; this.preview.hidden = false;
    this.recipeCatalog = this.plugin.catalog?.key ?? '';
    this.cropMode = false; this.cropDraft = null; this.zoom = 'fit'; this.recipe = structuredClone(this.plugin.settings.recipes[this.plugin.recipeKey(photo.id)] ?? freshRecipe());
    this.history = []; this.future = []; this.bitmap?.close(); this.bitmap = null; this.preview.empty(); empty(this.preview, 'Opening photo…', photo.name);
    this.renderToolbar(); this.renderFooter(); this.plugin.emit('selection');
    try {
      const decoded = await decodePhoto(photo, this.plugin.bridge);
      if (token !== this.previewId) { decoded.bitmap.close(); return; }
      this.bitmap = decoded.bitmap; this.embeddedPreview = decoded.embeddedPreview; this.renderPreview(); this.renderFooter(); this.plugin.emit('selection');
    } catch (error) { if (token === this.previewId) { this.preview.empty(); empty(this.preview, 'Preview unavailable', String(error)); } }
  }
  showGrid(): void {
    if (this.plugin.busy) return;
    if (this.recipeTimer) { clearTimeout(this.recipeTimer); this.recipeTimer = null; }
    if (this.current) void this.plugin.saveRecipe(this.current.id, this.recipe, this.recipeCatalog);
    this.previewId++; this.mode = 'grid'; this.bitmap?.close(); this.bitmap = null; this.preview.empty(); this.preview.hidden = true; this.grid.hidden = false;
    this.refreshEditedThumbnails(); this.grid.scrollTop = this.scrollTop; this.renderToolbar(); this.selectionChanged();
  }
  async navigate(delta: number, range = false): Promise<void> {
    if (this.navigating || this.plugin.busy) return;
    this.navigating = true;
    const mode = this.mode, currentId = this.current?.id ?? [...this.selected][0], token = this.requestId;
    try {
      const index = this.photos.findIndex(p => p.id === currentId);
      if (delta > 0 && index + delta >= this.photos.length && this.hasMore) await this.loadMore();
      if (token !== this.requestId || this.mode !== mode) return;
      const next = this.photos[index < 0 ? 0 : Math.max(0, Math.min(this.photos.length - 1, index + delta))];
      if (!next) return;
      if (mode === 'preview') await this.openPhoto(next);
      else {
        this.selected = toggleSelection(this.selected, this.photos.map(p => p.id), next.id, this.anchor ?? currentId ?? null, range, false);
        if (!range) this.anchor = next.id;
        this.current = next; this.selectionChanged();
        const tile = this.grid.querySelector<HTMLElement>(`.pw-tile[data-id="${next.id}"]`);
        tile?.focus({ preventScroll: true }); tile?.scrollIntoView({ block: 'nearest' });
      }
    } finally { this.navigating = false; }
  }
  async flushRecipe(): Promise<void> {
    if (this.recipeTimer) { clearTimeout(this.recipeTimer); this.recipeTimer = null; }
    if (this.current && this.mode === 'preview') await this.plugin.saveRecipe(this.current.id, this.recipe, this.recipeCatalog);
  }
  resetAfterFileSave(): void {
    if (this.recipeTimer) { clearTimeout(this.recipeTimer); this.recipeTimer = null; }
    if (this.renderTimer) { clearTimeout(this.renderTimer); this.renderTimer = null; }
    this.recipe = freshRecipe(); this.history = []; this.future = []; this.cropMode = false; this.cropDraft = null;
  }
  clearThumbnailCache(): void { this.thumbnails.dispose(); this.thumbnails = new ThumbnailCache(this.plugin.bridge, photo => this.plugin.settings.recipes[this.plugin.recipeKey(photo.id)], () => this.plugin.settings.cacheThumbnails); }
  async saveEdits(): Promise<void> { try { await saveEdits(this.plugin, this); } catch (error) { this.plugin.fail(error); } }
  async undoSavedEdits(): Promise<void> { await undoSavedEdits(this.plugin, this); }
  async undoEdit(): Promise<void> {
    if (this.plugin.busy || this.plugin.scanning) return;
    if (this.cropMode) { this.finishCrop(false); return; }
    if (this.mode === 'preview' && this.history.length) this.undoRecipe();
    else if (this.mode === 'preview' && hasEdits(this.recipe)) { this.future.push(structuredClone(this.recipe)); this.commitRecipe(freshRecipe(), false); this.plugin.emit('selection'); }
    else if (this.mode === 'grid' && this.plugin.settings.luckyUndo) await this.plugin.undoLuckyBatch();
    else await this.undoSavedEdits();
  }
  commitRecipe(next: Recipe, saveHistory = true): void {
    if (this.plugin.busy) return;
    if (saveHistory) { this.history.push(structuredClone(this.recipe)); if (this.history.length > 60) this.history.shift(); this.future = []; }
    this.recipe = structuredClone(next);
    if (this.renderTimer) clearTimeout(this.renderTimer); this.renderTimer = setTimeout(() => this.renderPreview(), 40);
    if (this.recipeTimer) clearTimeout(this.recipeTimer);
    const id = this.current?.id, recipe = structuredClone(this.recipe), catalog = this.recipeCatalog;
    if (id !== undefined) this.recipeTimer = setTimeout(() => { void this.plugin.saveRecipe(id, recipe, catalog); }, 250);
  }
  undoRecipe(): void { const previous = this.history.pop(); if (!previous) return; this.future.push(structuredClone(this.recipe)); this.commitRecipe(previous, false); this.plugin.emit('selection'); }
  redoRecipe(): void { if (this.plugin.busy || this.mode !== 'preview') return; const next = this.future.pop(); if (!next) return; this.history.push(structuredClone(this.recipe)); this.commitRecipe(next, false); this.plugin.emit('selection'); }
  async rotateSelected(): Promise<void> {
    if (this.plugin.busy) return;
    if (this.mode === 'preview') {
      this.cropMode = false; this.cropDraft = null;
      this.commitRecipe(rotateRecipe(this.recipe)); this.plugin.emit('selection');
    } else {
      const catalog = this.plugin.catalog?.key;
      this.plugin.settings.luckyUndo = Object.fromEntries([...this.selected].map(id => [this.plugin.recipeKey(id), this.plugin.settings.recipes[this.plugin.recipeKey(id)] ? structuredClone(this.plugin.settings.recipes[this.plugin.recipeKey(id)]) : null]));
      for (const id of this.selected) await this.plugin.saveRecipe(id, rotateRecipe(this.plugin.settings.recipes[this.plugin.recipeKey(id)] ?? freshRecipe()), catalog);
      await this.reload(true);
    }
  }
  private photoMenu(event: MouseEvent, photo: Photo): void {
    event.preventDefault();
    const invoke = (action: () => Promise<void>) => { void action().catch(error => this.plugin.fail(error)); };
    new Menu()
      .addItem(i => i.setTitle('Open With Explorer').setIcon('folder-open').setDisabled(!this.plugin.online || !photo.path).onClick(() => invoke(() => revealPhoto(photo.path!))))
      .addItem(i => i.setTitle('Open with default application').setIcon('external-link').setDisabled(!this.plugin.online || !photo.path).onClick(() => invoke(() => openPhotoDefault(photo.path!))))
      .addItem(i => i.setTitle('Open With App').setIcon('app-window').setDisabled(!this.plugin.online || !photo.path).onClick(() => invoke(() => openPhotoWith(photo.path!, this.app))))
      .addSeparator()
      .addItem(i => i.setTitle('Cut').setIcon('scissors').onClick(() => this.plugin.copyPhotos([...this.selected], true)))
      .addItem(i => i.setTitle('Copy').setIcon('copy').onClick(() => this.plugin.copyPhotos([...this.selected])))
      .addItem(i => i.setTitle('Paste').setIcon('clipboard-paste').setDisabled(!this.plugin.online || !this.plugin.clipboard || !photo.path).onClick(() => this.plugin.pastePhotos(dirname(photo.path!))))
      .addItem(i => i.setTitle('Rename').setIcon('pencil').onClick(() => this.plugin.renamePhoto(photo)))
      .addItem(i => i.setTitle('Delete').setIcon('trash-2').onClick(() => this.plugin.deletePhotos([...this.selected])))
      .addSeparator()
      .addItem(i => i.setTitle('I’m Feeling Lucky').setIcon('wand-sparkles').onClick(() => { if (this.mode === 'preview') { this.commitRecipe({ ...this.recipe, auto: 100 }); this.plugin.emit('selection'); } else void this.plugin.luckyBatch(); }))
      .addItem(i => i.setTitle('Export photos…').setIcon('download').onClick(() => this.plugin.exportPhotos()))
      .addItem(i => i.setTitle('Rotate').setIcon('rotate-cw').onClick(() => { void this.rotateSelected(); }))
      .addItem(i => i.setTitle('Identify people').setIcon('users').setDisabled(!this.plugin.online || !photo.path).onClick(() => new IdentifyPeople(this.plugin, this, photo).open()))
      .addItem(i => i.setTitle('Add Tag').setIcon('tags').onClick(() => this.plugin.tagPrompt()))
      .addItem(i => i.setTitle('Create photo note').setIcon('file-plus').onClick(() => invoke(() => this.plugin.createPhotoNote(photo))))
      .addItem(i => i.setTitle(this.mode === 'preview' ? 'Return to thumbnails' : 'Open preview').setIcon('image').onClick(() => { if (this.mode === 'preview') this.showGrid(); else void this.openPhoto(photo); }))
      .showAtMouseEvent(event);
  }
  private setZoom(value: number | 'fit'): void {
    let canvas = this.preview.querySelector<HTMLCanvasElement>('canvas');
    const wasFit = this.zoom === 'fit';
    const oldWidth = canvas?.getBoundingClientRect().width || 1, oldHeight = canvas?.getBoundingClientRect().height || 1;
    const centerX = wasFit ? .5 : (this.preview.scrollLeft + this.preview.clientWidth / 2) / oldWidth;
    const centerY = wasFit ? .5 : (this.preview.scrollTop + this.preview.clientHeight / 2) / oldHeight;
    this.zoom = value;
    if (wasFit && value !== 'fit') { this.renderPreview(); canvas = this.preview.querySelector<HTMLCanvasElement>('canvas'); }
    this.preview.toggleClass('pw-preview-fit', value === 'fit');
    if (canvas) {
      canvas.style.width = value === 'fit' ? '' : Number(canvas.dataset.fullWidth) * value + 'px';
      canvas.style.height = value === 'fit' ? '' : Number(canvas.dataset.fullHeight) * value + 'px';
      this.preview.scrollLeft = centerX * canvas.getBoundingClientRect().width - this.preview.clientWidth / 2;
      this.preview.scrollTop = centerY * canvas.getBoundingClientRect().height - this.preview.clientHeight / 2;
    }
  }
  renderPreview(before = false): void {
    if (!this.bitmap || this.mode !== 'preview') return;
    const recipe = before ? freshRecipe() : structuredClone(this.recipe);
    if (this.cropMode) recipe.crop = { x: 0, y: 0, width: 1, height: 1 };
    const canvas = renderPhoto(this.bitmap, recipe, this.zoom === 'fit' ? 1800 : Math.min(6000, Math.max(this.bitmap.width, this.bitmap.height)));
    const scale = Math.max(this.bitmap.width, this.bitmap.height) / Math.max(1, Math.min(this.zoom === 'fit' ? 1800 : 6000, Math.max(this.bitmap.width, this.bitmap.height)));
    canvas.dataset.fullWidth = String(canvas.width * scale); canvas.dataset.fullHeight = String(canvas.height * scale);
    this.preview.empty(); this.preview.toggleClass('pw-preview-fit', this.zoom === 'fit');
    canvas.addEventListener('contextmenu', event => { if (this.current) this.photoMenu(event, this.current); });
    const frame = this.preview.createDiv('pw-image-frame'); frame.appendChild(canvas); canvas.addClass('pw-image-canvas');
    if (this.zoom !== 'fit') { canvas.style.width = Number(canvas.dataset.fullWidth) * this.zoom + 'px'; canvas.style.height = Number(canvas.dataset.fullHeight) * this.zoom + 'px'; }
    if (!this.cropMode) {
      let pan: { x: number; y: number; left: number; top: number } | null = null;
      canvas.addClass('pw-pannable');
      canvas.addEventListener('pointerdown', event => { if (this.zoom === 'fit') return; event.preventDefault(); pan = { x: event.clientX, y: event.clientY, left: this.preview.scrollLeft, top: this.preview.scrollTop }; canvas.setPointerCapture(event.pointerId); });
      canvas.addEventListener('pointermove', event => { if (pan) { this.preview.scrollLeft = pan.left - event.clientX + pan.x; this.preview.scrollTop = pan.top - event.clientY + pan.y; } });
      canvas.addEventListener('pointerup', () => { pan = null; });
      canvas.addEventListener('pointercancel', () => { pan = null; });
    }
    if (this.cropMode) {
      frame.addClass('pw-cropping');
      const pixelRatio = this.recipe.cropRatio === 'original' ? ((this.recipe.quarterTurns ?? 0) % 2 ? this.bitmap.height / this.bitmap.width : this.bitmap.width / this.bitmap.height) : Number(this.recipe.cropRatio);
      const ratio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio * canvas.height / canvas.width : 0;
      this.cropDraft = fitCropRatio(this.cropDraft ?? this.recipe.crop, ratio);
      const overlay = frame.createDiv('pw-crop-overlay'); overlay.tabIndex = 0; overlay.setAttribute('aria-label', 'Move crop area with arrow keys; Enter applies, Escape cancels');
      const handles: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
      for (const handle of handles) {
        const control = overlay.createEl('button', { cls: 'pw-crop-handle pw-crop-' + handle, attr: { 'aria-label': 'Resize crop ' + handle, 'data-handle': handle } });
        control.addEventListener('keydown', event => adjustKey(event, handle));
      }
      const paint = () => { const crop = this.cropDraft!; overlay.style.left = crop.x * 100 + '%'; overlay.style.top = crop.y * 100 + '%'; overlay.style.width = crop.width * 100 + '%'; overlay.style.height = crop.height * 100 + '%'; };
      const adjustKey = (event: KeyboardEvent, handle?: Handle) => {
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        const step = event.shiftKey ? 10 : 1, rect = canvas.getBoundingClientRect();
        const dx = (event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0) / rect.width;
        const dy = (event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0) / rect.height;
        this.cropDraft = handle ? resizeCrop(this.cropDraft!, handle, dx, dy, ratio) : moveCrop(this.cropDraft!, dx, dy); paint();
      };
      overlay.addEventListener('keydown', event => { if (event.target === overlay) adjustKey(event); });
      const point = (event: PointerEvent) => { const rect = canvas.getBoundingClientRect(); return { x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)) }; };
      let drag: { start: { x: number; y: number }; crop: Recipe['crop']; mode: Handle | 'move' | 'draw' } | null = null;
      frame.addEventListener('pointerdown', event => {
        if (event.button !== 0) return; event.preventDefault(); event.stopPropagation();
        const target = event.target as HTMLElement, handle = target.dataset.handle as Handle | undefined;
        drag = { start: point(event), crop: { ...this.cropDraft! }, mode: handle ?? (overlay.contains(target) ? 'move' : 'draw') };
        frame.setPointerCapture(event.pointerId); (handle ? target : overlay).focus();
      });
      frame.addEventListener('pointermove', event => {
        if (!drag) return; const end = point(event), dx = end.x - drag.start.x, dy = end.y - drag.start.y;
        this.cropDraft = drag.mode === 'move' ? moveCrop(drag.crop, dx, dy) : drag.mode === 'draw' ? drawCrop(drag.start, end, ratio) : resizeCrop(drag.crop, drag.mode, dx, dy, ratio); paint();
      });
      frame.addEventListener('pointerup', event => { drag = null; if (frame.hasPointerCapture(event.pointerId)) frame.releasePointerCapture(event.pointerId); });
      frame.addEventListener('pointercancel', () => { if (drag) this.cropDraft = drag.crop; drag = null; paint(); });
      paint();
    }
  }
  beginCrop(): void { this.cropMode = true; this.cropDraft = { ...this.recipe.crop }; this.renderPreview(); this.plugin.emit('selection'); }
  finishCrop(apply: boolean): void {
    const draft = this.cropDraft; this.cropMode = false; this.cropDraft = null;
    if (apply && draft) this.commitRecipe({ ...this.recipe, crop: draft });
    this.renderPreview(); this.plugin.emit('selection'); this.contentEl.focus();
  }

  drawHistogram(canvas: HTMLCanvasElement): void {
    if (!this.bitmap) return;
    const sample = renderPhoto(this.bitmap, this.recipe, 300), context = sample.getContext('2d')!;
    const bins = histogram(context.getImageData(0, 0, sample.width, sample.height).data), max = Math.max(...bins, 1);
    canvas.width = 256; canvas.height = 65; const out = canvas.getContext('2d')!;
    out.fillStyle = '#8aa9b8'; bins.forEach((value, i) => out.fillRect(i, 65 - value / max * 65, 1, value / max * 65)); sample.width = sample.height = 1;
  }
  async exportCopy(): Promise<void> { await this.flushRecipe(); this.plugin.exportPhotos(); }

}

export class InspectorView extends PhotoView {
  private closedSections = new Set<string>();
  getViewType(): string { return VIEW_TYPES.inspector; }
  getDisplayText(): string { return 'Photo inspector'; }
  getIcon(): string { return 'sliders-horizontal'; }
  async onOpen(): Promise<void> { this.base(); this.listen('selection', () => this.render()); this.listen('catalog', () => this.render()); this.render(); }
  render(): void {
    const scroll = this.contentEl.scrollTop; this.contentEl.empty();
    this.contentEl.createDiv('pw-panel-head').createEl('strong', { text: 'Photo inspector' });
    const browser = this.plugin.activeBrowser;
    const selected = browser?.photos.filter(p => browser.selected.has(p.id)) ?? [];
    if (browser?.current && !selected.some(p => p.id === browser.current!.id) && browser.mode === 'preview') selected.push(browser.current);
    if (!browser || !selected.length) { empty(this.contentEl, 'Select a photo', 'Properties, tags, ratings, and editing tools appear here.'); return; }
    const photo = selected[0], multiple = selected.length > 1;
    this.contentEl.createEl('p', { cls: 'pw-inspector-title', text: multiple ? `${selected.length} photos selected` : photo.name });
    const shared = (key: keyof Photo) => selected.every(p => p[key] === photo[key]) ? String(photo[key] ?? '') : 'mixed';
    const label = (name: string, value: string) => { const row = this.contentEl.createDiv('pw-property'); row.createSpan({ text: name }); row.createSpan({ text: value }); };
    if (!multiple) {
      label('Dimensions', `${photo.width ?? '?'} × ${photo.height ?? '?'}`); label('Captured', photo.date ?? 'Unknown');
      label('Camera', photo.camera || 'Unknown'); if (photo.lens) label('Lens', photo.lens);
      label('Format', photo.format || extname(photo.name)); label('Size', photo.fileSize ? (photo.fileSize / 1048576).toFixed(1) + ' MB' : 'Unknown');
      this.contentEl.createEl('p', { cls: 'pw-file-path', text: photo.path ?? 'Collection folder is not mapped.' });
    }
    for (const [name, key, values] of [['Rating', 'rating', ['Unrated', '★', '★★', '★★★', '★★★★', '★★★★★']], ['Color', 'color', COLORS], ['Pick', 'pick', PICKS]] as const) {
      new Setting(this.contentEl).setName(name).addDropdown(d => {
        if (shared(key) === 'mixed') d.addOption('mixed', 'Mixed');
        values.forEach((v, i) => d.addOption(String(i), v)); d.setValue(shared(key));
        d.onChange(value => { if (value !== 'mixed') void this.plugin.apply({ [key]: Number(value) }); });
      });
    }
    const drafts = this.plugin.catalog?.tagDrafts ?? {};
    const tagsFor = (p: Photo) => drafts[p.id] ?? p.tags;
    const commonTags = tagsFor(photo).filter(tag => selected.every(p => tagsFor(p).includes(tag)));
    this.contentEl.createEl('p', { cls: 'pw-eyebrow', text: multiple ? 'Shared tags' : 'Tags' });
    const tags = this.contentEl.createDiv('pw-tag-chips');
    for (const tag of commonTags) button(tags, tag + ' ×', () => { void this.plugin.apply({ removeTags: [tag] }); }, `Remove ${tag} from selection`).addClass('pw-tag-chip');
    button(tags, '+ Add tags', () => this.plugin.tagPrompt());
    if (multiple && selected.some(p => tagsFor(p).length !== commonTags.length)) this.contentEl.createEl('p', { cls: 'pw-hint', text: 'Some photos have additional tags. Existing tags are preserved.' });
    for (const [name, key] of [['Title', 'title'], ['Caption', 'caption']] as const) {
      const current = shared(key);
      new Setting(this.contentEl).setName(name).setDesc(current === 'mixed' ? 'Mixed values' : current || 'Not set').addButton(b => b.setButtonText('Edit').onClick(() => new TextPrompt(this.plugin, `Edit ${name.toLowerCase()}`, `Apply to ${selected.length} selected photo${multiple ? 's' : ''}.`, current === 'mixed' ? '' : current, value => { void this.plugin.apply({ [key]: value }); }).open()));
    }
    if (selected.some(p => drafts[p.id])) this.contentEl.createEl('p', { cls: 'pw-sync-note', text: 'Tag changes pending' });
    else if (selected.some(p => p.pending)) this.contentEl.createEl('p', { cls: 'pw-sync-note', text: 'Metadata saved to files' });
    if (!multiple) button(this.contentEl, 'Create photo note', () => { void this.plugin.createPhotoNote(photo).catch(error => this.plugin.fail(error)); });
    if (browser.mode === 'preview' && !multiple) this.editor(browser);
    else if (!multiple) button(this.contentEl, 'Open preview & edit', () => { void browser.openPhoto(photo); });
    this.contentEl.scrollTop = scroll;
  }
  private editor(browser: BrowserView): void {
    const group = (parent: HTMLElement, title: string): HTMLDetailsElement => {
      const details = parent.createEl('details', { cls: 'pw-adjustment-section' }); details.open = !this.closedSections.has(title);
      details.createEl('summary', { text: title });
      details.addEventListener('toggle', () => { if (details.open) this.closedSections.delete(title); else this.closedSections.add(title); });
      return details;
    };
    const section = group(this.contentEl, 'Image adjustments'); section.addClass('pw-editor');
    let controls: HTMLElement;
    if (browser.embeddedPreview) section.createEl('p', { cls: 'pw-hint', text: 'RAW / embedded preview. Adjustments can be previewed, but full-quality export requires a developed image.' });
    const histogramCanvas = section.createEl('canvas', { cls: 'pw-histogram', attr: { 'aria-label': 'Luminance histogram' } }); browser.drawHistogram(histogramCanvas);
    button(section, 'I’m Feeling Lucky', () => { browser.commitRecipe({ ...browser.recipe, auto: 100 }); this.render(); }).addClass('pw-lucky');
    const slider = (name: string, key: keyof Recipe, min: number, max: number, step: number) => {
      const row = controls.createDiv('pw-adjustment'); const heading = row.createDiv('pw-adjustment-label'); heading.createSpan({ text: name }); const value = heading.createSpan({ text: String(browser.recipe[key]) });
      const input = row.createEl('input', { type: 'range', attr: { min: String(min), max: String(max), step: String(step), 'aria-label': name } }); input.value = String(browser.recipe[key]);
      let baseline: Recipe | null = null;
      input.addEventListener('pointerdown', () => { baseline = structuredClone(browser.recipe); });
      input.addEventListener('input', () => {
        const next = { ...browser.recipe, [key]: Number(input.value) };
        if (key === 'black') next.black = Math.min(next.black, next.white - 1);
        if (key === 'white') next.white = Math.max(next.white, next.black + 1);
        value.setText(String(next[key])); browser.commitRecipe(next, baseline === null); baseline ??= structuredClone(browser.recipe);
      });
      input.addEventListener('change', () => { if (baseline) { const final = structuredClone(browser.recipe); browser.recipe = baseline; browser.commitRecipe(final); baseline = null; } browser.drawHistogram(histogramCanvas); });
    };
    controls = group(section, 'Color and tone');
    slider('Automatic strength', 'auto', 0, 100, 1);
    slider('Exposure', 'exposure', -3, 3, .05); slider('Contrast', 'contrast', -75, 100, 1);
    slider('Highlights', 'highlights', -100, 100, 1); slider('Shadows', 'shadows', -100, 100, 1);
    slider('Temperature', 'temperature', -100, 100, 1); slider('Tint', 'tint', -100, 100, 1);
    slider('Saturation', 'saturation', -100, 100, 1); slider('Vibrance', 'vibrance', -100, 100, 1);
    controls = group(section, 'Levels');
    slider('Black point', 'black', 0, 254, 1); slider('White point', 'white', 1, 255, 1); slider('Midtone gamma', 'gamma', .2, 3, .05);
    controls = group(section, 'Geometry'); slider('Straighten', 'angle', -15, 15, .1);
    new Setting(controls).setName('Crop ratio').addDropdown(d => {
      for (const [value, label] of [['free', 'Free'], ['original', 'Original'], ['1', '1:1'], [String(4 / 3), '4:3'], [String(3 / 2), '3:2'], [String(16 / 9), '16:9'], [String(2 / 3), '2:3'], [String(3 / 4), '3:4']]) d.addOption(value, label);
      if (!['free', 'original', '1', String(4 / 3), String(3 / 2), String(16 / 9), String(2 / 3), String(3 / 4)].includes(browser.recipe.cropRatio)) d.addOption(browser.recipe.cropRatio, 'Custom');
      d.setValue(browser.recipe.cropRatio).onChange(value => browser.commitRecipe({ ...browser.recipe, cropRatio: value }));
    });
    const actions = controls.createDiv('pw-actions');
    if (browser.cropMode) { button(actions, 'Apply crop', () => browser.finishCrop(true)); button(actions, 'Cancel crop', () => browser.finishCrop(false)); }
    else button(actions, 'Adjust crop', () => browser.beginCrop());
    button(actions, 'Custom ratio', () => new TextPrompt(this.plugin, 'Custom crop ratio', 'Enter width:height, such as 5:7.', '5:7', value => { const [w, h] = value.split(':').map(Number); if (!(w > 0 && h > 0)) { new Notice('Use a positive width:height ratio.'); return; } browser.commitRecipe({ ...browser.recipe, cropRatio: String(w / h) }); this.render(); }).open());

    button(actions, 'Reset crop', () => { browser.commitRecipe({ ...browser.recipe, crop: { x: 0, y: 0, width: 1, height: 1 } }); });
    if (browser.cropMode) section.createEl('p', { cls: 'pw-hint', text: 'Drag the crop area to move it, or drag its handles to resize. Apply crop (Enter) commits; Escape cancels. Focus a handle and use arrow keys for fine adjustments.' });
    button(section, 'Reset all adjustments', () => { browser.commitRecipe(freshRecipe()); this.render(); });
    section.createEl('p', { cls: 'pw-hint', text: 'Adjustments are stored in this vault until you save or export. Cmd/Ctrl+S writes them to JPEG, PNG, or WebP originals with recovery backups. Export offers original format, PNG, or JPG. Rendering uses 8-bit sRGB; JPG is re-encoded.' });
  }
}
