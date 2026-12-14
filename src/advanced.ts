import { HelperProblem, showHelperProblem } from './helper-help';
import { ItemView, Notice, Setting, WorkspaceLeaf } from 'obsidian';
import { FaceReview, faceReviewType } from './face-review';
import { basename } from 'node:path';
import type PhotoWorkspace from './main';
import type { Photo } from './types';

const titles = { duplicates: 'Duplicate wizard', people: 'People recognition', semantic: 'Semantic search' };
type Feature = keyof typeof titles;
const features = Object.keys(titles) as Feature[];
const viewId = (feature: Feature) => 'photo-workspace-' + feature;
const descriptions = {
  duplicates: 'Find identical pictures or review possible resized, cropped, and adjusted versions. Uses Pillow and OpenCV.',
  people: 'Name faces and review suggestions on other photos. Downloads OpenCV and two face models (about 39 MB of models).',
  semantic: 'Search image content with phrases like “rusty door”. Downloads ONNX Runtime, a tokenizer, and CLIP models (about 156 MB of models).'
};
const installations = new WeakSet<PhotoWorkspace>();

export function advancedSettings(el: HTMLElement, plugin: PhotoWorkspace): void {
  const section = el.createEl('details', {cls:'pw-advanced-settings'});
  section.createEl('summary', { text: 'Advanced' });
  section.createEl('p', { text: 'Set up the tools you want, then open them from the command palette. Setup downloads packages from PyPI and models from Hugging Face into this vault’s plugin folder. Searches and photo scans run locally.' });
  new Setting(section).setName('Show hidden photos')
    .setDesc('Include photos whose filenames start with a period. Changing this setting scans your photo folder. Run the relevant advanced scan to analyze newly discovered photos.')
    .addToggle(toggle => toggle.setValue(plugin.settings.showHiddenPhotos).onChange(async value => {
      if (plugin.busy || plugin.scanning) {
        toggle.setValue(plugin.settings.showHiddenPhotos);
        new Notice('Wait for the current photo operation to finish, then try again.');
        return;
      }
      plugin.settings.showHiddenPhotos = value;
      await plugin.save();
      plugin.emit('photo-visibility');
      if (plugin.hasConnection()) await plugin.refresh();
    }));
  for (const feature of features) {
    const setting = new Setting(section).setName(titles[feature]).setDesc(descriptions[feature]);
    const status = section.createEl('small', { attr: { role: 'status' } });
    setting.addButton(button => {
      button.setButtonText('Set up').onClick(async () => {
        if (installations.has(plugin)) { new Notice('Another tool is being installed.'); return; }
        installations.add(plugin); button.setDisabled(true); status.setText('Downloading and installing…');
        try {
          await plugin.bridge.run('advanced-install', { feature });
          status.setText('Ready. Open ' + titles[feature] + ' from the command palette.');
          button.setButtonText('Repair');
        } catch (e) { showHelperProblem(status, e, section => plugin.openSettings(section)); }
        finally { installations.delete(plugin); button.setDisabled(false); }
      });
      section.addEventListener('toggle', async () => {
        if (!section.open || installations.has(plugin)) return;
        try { if (await plugin.bridge.run('advanced-status', { feature })) { status.setText('Ready'); button.setButtonText('Repair'); } } catch (e) { showHelperProblem(status, e, section => plugin.openSettings(section)); }
      });
    });
    if (feature === 'people') {
      resultLimit('Faces per approval batch', 'faceReviewBatchSize', 500,
        'Choose 1–500 faces per review grid. The default is 48. Changes apply when you open or advance a batch.');
    }
    if (feature === 'semantic') {
      resultLimit('Maximum semantic search results', 'semanticResultLimit', 10000,
        'Choose 1–10,000 photos per search. The default is 500. Changes apply to your next search.');
    }
  }

  function resultLimit(name: string, key: 'faceReviewBatchSize' | 'semanticResultLimit', max: number, description: string): void {
    new Setting(section).setName(name).setDesc(description).addText(field => {
      const input = field.inputEl;
      input.type = 'number';
      input.min = '1';
      input.max = String(max);
      input.step = '1';
      input.required = true;
      input.setAttribute('aria-label', name);
      input.value = String(plugin.settings[key]);
      input.addEventListener('change', () => {
        if (!input.validity.valid) {
          new Notice('Enter a whole number from 1 to ' + max.toLocaleString() + '.');
          input.value = String(plugin.settings[key]);
          return;
        }
        plugin.settings[key] = input.valueAsNumber;
        void plugin.save().catch(error => plugin.fail(error));
      });
    });
  }
}

export function registerAdvanced(plugin: PhotoWorkspace): void {
  plugin.registerView(faceReviewType, leaf => new FaceReview(leaf, plugin));
  plugin.registerView(reviewType, leaf => new DuplicateReview(leaf, plugin));
  for (const feature of features) {
    plugin.registerView(viewId(feature), leaf => new AnalysisView(leaf, plugin, feature));
    plugin.addCommand({ id: 'advanced-' + feature, name: titles[feature], callback: async () => {
      const workspace = plugin.app.workspace;
      const type = viewId(feature);
      if (feature === 'duplicates') {
        const existing = workspace.getLeavesOfType(type);
        if (!existing.some(leaf => leaf.getRoot() === workspace.leftSplit)) {
          const left = workspace.getLeftLeaf(false);
          if (!left) throw new Error('Could not open Duplicate wizard in the left sidebar.');
          await left.setViewState({type, active: true});
          for (const old of existing) old.detach();
        }
        const left = workspace.getLeavesOfType(type).find(leaf => leaf.getRoot() === workspace.leftSplit);
        if (left) await workspace.revealLeaf(left);
        return;
      }
      const leaf = await plugin.ensureView(type, 'right');
      await plugin.app.workspace.revealLeaf(leaf);
    } });
  }
}

interface Hit { id: number; path: string; key: string; preview: string; guess: string; hash: string; tags: string[]; rating: number; stamp?: string; width?: number; height?: number; reason?: string; }
const reviewType = 'photo-workspace-duplicate-review';

function photoDetails(hit: Hit): string {
  return [hit.width && hit.height ? hit.width + ' × ' + hit.height : '',
    hit.rating ? hit.rating + ' stars' : 'Unrated', ...hit.tags].filter(Boolean).join(' · ');
}

function trashCopy(plugin: PhotoWorkspace, collection: string, group: Hit[], target: Hit): void {
  if (collection !== plugin.connectionKey()) { new Notice('Collection changed. Reopen the comparison.'); return; }
  const keeper = group.find(item => item.id !== target.id && item.path !== target.path);
  if (!keeper) return;
  plugin.deletePhotos([target.id], {
    path: target.path,
    verify: async () => {
      if (collection !== plugin.connectionKey()) throw new Error('Collection changed. Reopen the comparison.');
      await plugin.bridge.run('advanced-verify', {
        feature: 'duplicates', mode: target.reason ? 'versions' : 'exact', hash: target.hash,
        items: [keeper, target].map(({id, path, stamp}) => ({id, path, stamp}))
      });
    },
    removed: () => {
      for (const leaf of plugin.app.workspace.getLeavesOfType(reviewType)) {
        if (leaf.view instanceof DuplicateReview) leaf.view.removeCopy(collection, target.id);
      }
      plugin.emit('duplicate-removed');
    }
  });
}

class DuplicateReview extends ItemView {
  private items: Hit[] = [];
  private collection = '';
  private observer?: IntersectionObserver;
  constructor(leaf: WorkspaceLeaf, private plugin: PhotoWorkspace) { super(leaf); }
  getViewType() { return reviewType; }
  getDisplayText() { return 'Compare photos'; }
  getIcon() { return 'columns-2'; }
  async onOpen() {
    const reset = () => {
      this.items = [];
      this.observer?.disconnect();
      this.contentEl.setText('Choose Compare side by side in the Duplicate wizard.');
    };
    reset();
    this.register(this.plugin.subscribe('photo-visibility', reset));
  }
  async onClose() { this.observer?.disconnect(); }
  removeCopy(collection: string, id: number) {
    if (this.collection === collection && this.items.some(item => item.id === id)) {
      this.display(this.items.filter(item => item.id !== id), collection);
    }
  }
  display(items: Hit[], collection: string) {
    this.observer?.disconnect();
    this.items = items;
    this.collection = collection;
    this.contentEl.empty();
    this.contentEl.createEl('h3', {text: items.length === 1 ? 'Remaining copy' :
      items[0]?.reason ? 'Similar versions' : 'Identical pictures'});
    const grid = this.contentEl.createDiv('pw-comparison-grid');
    const targets = new Map<Element, Hit>();
    this.observer = new IntersectionObserver((entries, observer) => {
      for (const entry of entries) {
        const hit = targets.get(entry.target);
        if (!hit || !entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        const frame = entry.target as HTMLElement;
        if (collection !== this.plugin.connectionKey()) { frame.setText('Collection changed.'); continue; }
        void this.plugin.bridge.run<string>('advanced-review-preview', {feature: 'duplicates', id: hit.id, path: hit.path})
          .then(data => {
            if (!frame.isConnected) return;
            if (!data) throw new Error('Preview unavailable');
            frame.empty();
            frame.createEl('img', {attr: {src: 'data:image/jpeg;base64,' + data, alt: basename(hit.path)}});
          }).catch(() => frame.setText('Preview unavailable'));
      }
    }, {root: this.contentEl});
    for (const hit of items) {
      const copy = grid.createEl('section');
      const frame = copy.createDiv({cls: 'pw-comparison-image', text: 'Loading photo…'});
      targets.set(frame, hit);
      this.observer.observe(frame);
      copy.createEl('strong', {text: basename(hit.path)});
      copy.createEl('small', {text: hit.path});
      copy.createEl('small', {text: photoDetails(hit)});
      if (items.length > 1) copy.createEl('button', {text: 'Trash'}).onclick =
        () => trashCopy(this.plugin, collection, items, hit);
    }
  }
}

class AnalysisView extends ItemView {
  private duplicateMode = 'exact';
  private fuzz = 50;
  private offset = 0;
  private query = '';
  private controller?: AbortController;
  private results!: HTMLElement;
  private status!: HTMLElement;
  private revision = 0;
  constructor(leaf: WorkspaceLeaf, private plugin: PhotoWorkspace, private feature: Feature) { super(leaf); }
  getViewType() { return viewId(this.feature); }
  getDisplayText() { return titles[this.feature]; }
  getIcon() { return { duplicates: 'copy', people: 'users', semantic: 'search' }[this.feature]; }
  async onClose() { this.controller?.abort(); this.revision++; }
  async onOpen() {
    this.contentEl.empty();
    this.contentEl.createEl('h3', { text: this.getDisplayText() });
    this.status = this.contentEl.createEl('p', { attr: { role: 'status' } });
    try {
      const ready = await this.plugin.bridge.run('advanced-status', {feature:this.feature});
      if (!ready) throw new HelperProblem('To start using ' + this.getDisplayText() + ', open setup instructions and choose Set up beside its name. When it says Ready, come back and try again.', 'advanced');
    } catch (error) {
      this.showProblem(error, () => this.onOpen());
      return;
    }
    if (this.feature === 'duplicates') {
      new Setting(this.contentEl).setName('Compare').setDesc('Scan once for each comparison you want to use. Review possible edits before choosing which files to keep.').addDropdown(menu => menu
        .addOption('exact', 'Identical pictures').addOption('versions', 'Similar versions')
        .setValue(this.duplicateMode).onChange(mode => {
          if (this.controller) {
            menu.setValue(this.duplicateMode);
            new Notice('Pause the current scan before switching comparisons.');
            return;
          }
          this.duplicateMode = mode;
          this.offset = 0;
          void this.show();
        }));
    }
    const controls = new Setting(this.contentEl);
    controls.addButton(b => b.setButtonText('Scan collection').onClick(async () => {
      if (this.controller) return;
      const controller = new AbortController(); this.controller = controller;
      b.setDisabled(true); this.status.setText('Opening the local collection…');
      try {
        const r = await this.plugin.bridge.run<{processed:number; reused:number; errors:number}>('advanced-scan', { feature: this.feature, mode: this.duplicateMode }, p => this.status.setText('Scanned ' + p.processed + ' of ' + p.total), controller.signal);
        this.offset = 0; await this.show();
        this.status.setText('Scanned ' + r.processed + ' · reused ' + r.reused + ' · skipped ' + r.errors);
      } catch (e) { if (controller.signal.aborted) this.status.setText('Paused. Scan again to resume.'); else this.showProblem(e, () => b.buttonEl.click()); }
      finally { this.controller = undefined; b.setDisabled(false); }
    })).addButton(b => b.setButtonText('Pause').onClick(() => this.controller?.abort()));
    if (this.feature === 'people') new Setting(this.contentEl).setName('Match fuzziness').setDesc('Higher values suggest looser matches. Confirm a name to teach it.').addSlider(s => s.setLimits(0,100,1).setValue(this.fuzz).setDynamicTooltip().onChange(v => { this.fuzz = v; })).addButton(b => b.setButtonText('Update suggestions').onClick(() => this.show()));
    if (this.feature === 'people') {
      new Setting(this.contentEl).addButton(b => b.setButtonText('Review face matches').onClick(async () => {
        try {
          const leaf = await this.plugin.ensureView(faceReviewType,'center');
          await this.app.workspace.revealLeaf(leaf);
          if (leaf.view instanceof FaceReview) await leaf.view.openReview(this.fuzz);
        } catch (error) { this.plugin.fail(error); }
      }));
      this.register(this.plugin.subscribe('faces-confirmed', () => { void this.show(true); }));
      let refreshTimer: ReturnType<typeof setTimeout>;
      this.register(this.plugin.subscribe('face-exclusions-changed', () => {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => { void this.show(true); }, 400);
      }));
      this.register(() => clearTimeout(refreshTimer));
    }
    if (this.feature === 'semantic') {
      new Setting(this.contentEl).addText(t => {
        t.setPlaceholder('Search photos, e.g. rusty door').onChange(v => this.query = v.trim());
        t.inputEl.addEventListener('keydown', e => { if (e.key === 'Enter') void this.show(); });
      }).addButton(b => b.setButtonText('Search').onClick(() => this.show()));
    }
    if (this.feature === 'duplicates') {
      this.register(this.plugin.subscribe('duplicate-removed', () => { void this.show(); }));
    }
    this.register(this.plugin.subscribe('photo-visibility', () => {
      this.offset = 0;
      if (this.feature !== 'semantic') void this.show();
    }));
    this.results = this.contentEl.createDiv('pw-analysis-results');
    await this.show();
  }
  private showProblem(error: unknown, retry?: () => void) {
    showHelperProblem(this.status, error, section => this.plugin.openSettings(section), retry);
  }
  private openPhoto(hit: Hit, collection: string) {
    if (collection !== this.plugin.connectionKey()) return;
    void (async () => {
      const photo = await this.plugin.bridge.run<Photo>('photo', { id: hit.id });
      if (photo.path !== hit.path) throw new Error('Photo location changed. Scan again.');
      const leaf = await this.plugin.ensureView('photo-workspace-browser','center');
      const browser = leaf.view as import('./views').BrowserView;
      await this.app.workspace.revealLeaf(leaf); await browser.openPhoto(photo);
    })().catch(e => this.plugin.fail(e));
  }
  private async show(keepPlace = false) {
    const rev = ++this.revision, collection = this.plugin.connectionKey(), query = this.query;
    if (!keepPlace) this.results.empty();
    if (!this.plugin.hasConnection()) { this.status.setText('Choose a photo folder in settings first.'); return; }
    if (this.feature === 'semantic' && !query) { this.status.setText('Scan the collection, then enter a description.'); return; }
    if (!keepPlace) this.status.setText('Loading results…');
    try {
      const rows = await this.plugin.bridge.run<(Hit | Hit[])[]>('advanced-results', { feature:this.feature, mode:this.duplicateMode, query, offset:this.offset, fuzz:this.fuzz });
      if (rev !== this.revision || collection !== this.plugin.connectionKey()) return;
      if (this.feature === 'semantic') {
        const leaf = await this.plugin.ensureView('photo-workspace-browser', 'center');
        await this.app.workspace.revealLeaf(leaf);
        if (rev !== this.revision || collection !== this.plugin.connectionKey()) return;
        if (this.plugin.busy || !this.plugin.catalog) throw new Error('Wait for the photo catalog to be ready, then search again.');
        const browser = leaf.view as import('./views').BrowserView;
        const hits = (rows as Hit[]).map(({id, path}) => ({id, path}));
        browser.filters = {semantic: {query, hits, catalog: this.plugin.catalog.key}};
        this.plugin.emit('filters');
        await browser.reload();
        if (rev === this.revision) this.status.setText(hits.length.toLocaleString() + ' ranked ' + (hits.length === 1 ? 'match' : 'matches') + '. Closest matches first.');
        return;
      }
      if (!rows.length && this.feature === 'people' && this.offset && keepPlace) {
        this.offset = Math.max(0, this.offset - 24);
        await this.show(true);
        return;
      }
      // Keep the old page mounted during the request, including any names being typed.
      const scroll = this.contentEl.scrollTop;
      const focus = this.contentEl.ownerDocument.activeElement?.closest('.pw-analysis-card');
      const focusIndex = keepPlace && focus ? Array.from(this.results.children).indexOf(focus) : -1;
      const drafts = new Map<string, string>();
      if (keepPlace) {
        for (const input of this.results.querySelectorAll<HTMLInputElement>('input[data-face]')) {
          if (input.value !== input.defaultValue) drafts.set(input.dataset.face!, input.value);
        }
      }
      this.results.empty();
      this.status.setText(rows.length ? '' : this.feature === 'people' ? 'No faces awaiting review on this page.' : 'No results on this page. Scan the collection to index photos.');
      for (const row of rows) {
        if (Array.isArray(row)) this.group(row, collection);
        else this.faceCard(row, collection, drafts);
      }
      const size = this.feature === 'duplicates' ? 10 : 24;
      if (this.offset) this.results.createEl('button',{text:'Previous'}).onclick = () => { this.offset = Math.max(0,this.offset-size); void this.show(); };
      if (rows.length === size) this.results.createEl('button',{text:'Next'}).onclick = () => { this.offset += size; void this.show(); };
      if (keepPlace) {
        const inputs = this.results.querySelectorAll<HTMLInputElement>('input[data-face]');
        if (focusIndex >= 0) inputs[Math.min(focusIndex, inputs.length - 1)]?.focus({preventScroll: true});
        this.contentEl.scrollTop = scroll;
      }
    } catch (e) { if (rev === this.revision) this.showProblem(e, () => this.show(keepPlace)); }
  }
  private faceCard(row: Hit, collection: string, drafts: Map<string, string>) {
    const card = this.results.createDiv('pw-analysis-card');
    if (row.preview) card.createEl('img',{attr:{src:'data:image/jpeg;base64,'+row.preview, width:'80', height:'80', alt:'Detected face'}});
    card.createEl('button',{text:basename(row.path), attr:{title:row.path}}).onclick = () => this.openPhoto(row,collection);
    const input = card.createEl('input',{placeholder:'Person name'});
    input.dataset.face = row.id + '/' + row.key;
    input.defaultValue = row.guess;
    input.value = drafts.get(input.dataset.face) ?? row.guess;
    const confirm = card.createEl('button',{text:'Confirm name'});
    const skip = card.createEl('button',{text:'Skip', attr:{title:'Remember to skip this face in this photo'}});
    const review = async (action: 'advanced-skip' | 'advanced-name') => {
      if (collection !== this.plugin.connectionKey() || this.plugin.busy || this.plugin.scanning) return;
      this.plugin.busy = true;
      skip.disabled = confirm.disabled = true;
      try {
        await this.plugin.bridge.run(action,{feature:'people',id:row.id,key:row.key,name:input.value});
        if (collection !== this.plugin.connectionKey()) return;
        if (this.contentEl.isConnected) await this.show(true);
        if (action === 'advanced-name') {
          this.plugin.catalog = await this.plugin.bridge.run('catalog');
          this.plugin.emit('tags'); this.plugin.emit('selection');
        }
      } catch (e) { this.showProblem(e); }
      finally { this.plugin.busy = false; skip.disabled = confirm.disabled = false; }
    };
    confirm.onclick = () => review('advanced-name');
    skip.onclick = () => review('advanced-skip');
  }
  private group(items: Hit[], collection: string) {
    const similar = Boolean(items[0].reason);
    const card = this.results.createDiv('pw-analysis-card');
    card.createEl('strong', {text: similar ? 'Possible versions of one photo' : items.length+' identical pictures'});
    if (similar) card.createEl('small', {text: items[0].reason});
    card.createEl('button', {text: 'Compare side by side'}).onclick = async () => {
      try {
        if (collection !== this.plugin.connectionKey()) throw new Error('Collection changed. Reopen the comparison.');
        const leaf = await this.plugin.ensureView(reviewType, 'center');
        await this.app.workspace.revealLeaf(leaf);
        if (leaf.view instanceof DuplicateReview) leaf.view.display(items, collection);
      } catch (error) { this.plugin.fail(error); }
    };
    for (const hit of items) {
      if (hit.preview) card.createEl('img', {attr: {src: 'data:image/jpeg;base64,' + hit.preview, alt: basename(hit.path)}});
      card.createEl('span', {text: hit.path});
      card.createEl('small', {text: photoDetails(hit)});
      card.createEl('button', {text: 'Trash'}).onclick = () => trashCopy(this.plugin, collection, items, hit);
    }
  }
}
