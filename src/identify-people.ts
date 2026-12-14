import { Modal, Notice } from 'obsidian';
import { HelperProblem, showHelperProblem } from './helper-help';
import type PhotoWorkspace from './main';
import type { Photo } from './types';
import type { BrowserView } from './views';

interface DetectedFace { key: string; preview: string; guess: string; confirmed: string | null }

export class IdentifyPeople extends Modal {
  private closed = false;
  private readonly catalog: string | undefined;

  constructor(private plugin: PhotoWorkspace, private browser: BrowserView, private photo: Photo) {
    super(plugin.app);
    this.catalog = plugin.catalog?.key;
  }

  async onOpen() {
    this.titleEl.setText('Identify people');
    this.contentEl.empty();
    this.contentEl.createEl('p', {text:this.photo.name});
    const status = this.contentEl.createDiv({text:'Looking for faces…', attr:{role:'status'}});
    const target = {feature:'people', catalog:this.catalog, id:this.photo.id, path:this.photo.path};
    try {
      if (!await this.plugin.bridge.run('advanced-status', {feature:'people'})) {
        throw new HelperProblem('Open Advanced settings and choose Set up beside People recognition. When it says Ready, try again.', 'advanced');
      }
      if (this.closed) return;
      const result = await this.plugin.bridge.run<{faces:DetectedFace[];stamp:string}>('advanced-identify-photo', target);
      if (this.closed) return;
      if (!result.faces.length) { status.setText('No faces available to tag in this photo.'); return; }
      const inputs = new Map<string, HTMLInputElement>();
      const list = this.contentEl.createDiv('pw-photo-faces');
      for (const [index, face] of result.faces.entries()) {
        const card = list.createDiv('pw-analysis-card');
        card.createEl('img', {attr:{src:'data:image/jpeg;base64,' + face.preview, width:'80', height:'80', alt:'Face ' + (index + 1)}});
        if (face.confirmed) { card.createSpan({text:'Confirmed · ' + face.confirmed}); continue; }
        const input = card.createEl('input', {type:'text', placeholder:'Person name', attr:{'aria-label':'Name for face ' + (index + 1)}});
        input.value = face.guess;
        inputs.set(face.key, input);
      }
      if (!inputs.size) { status.setText('All faces shown have confirmed names.'); return; }
      status.setText('Review the suggested names or enter your own. Leave a name blank to skip that face.');
      const save = this.contentEl.createEl('button', {text:'Save names', cls:'mod-cta'});
      const sync = () => { save.disabled = ![...inputs.values()].some(input => input.value.trim()); };
      list.addEventListener('input', sync);
      sync();
      save.onclick = async () => {
        if (this.plugin.busy || this.plugin.scanning) { new Notice('Wait for the current photo operation to finish, then save the names.'); return; }
        if (!this.plugin.settings.writesEnabled) {
          showHelperProblem(status, new HelperProblem('Turn on Metadata writing in Coherence Photo settings, then save the names.', 'setup'), section => this.plugin.openSettings(section));
          return;
        }
        const names = Object.fromEntries([...inputs].map(([key,input]) => [key,input.value.trim()]).filter(([,name]) => name));
        this.plugin.busy = true;
        save.disabled = true;
        for (const input of inputs.values()) input.disabled = true;
        status.setText('Saving names to this photo…');
        let saved = false;
        try {
          await this.plugin.bridge.run('advanced-confirm-photo', {...target, stamp:result.stamp, names});
          saved = true;
          if (!this.closed) this.close();
          new Notice((this.plugin.settings.deferTags ? 'Confirmed names and queued tags for ' : 'Saved names to ') + this.photo.name);
          if (this.catalog === this.plugin.catalog?.key) {
            const updated = await this.plugin.bridge.run<Photo>('photo', {id:this.photo.id});
            if (this.plugin.settings.deferTags) this.photo.tags = updated.tags;
            else this.browser.updatePhoto(updated.id, {tags:updated.tags});
            this.plugin.catalog = await this.plugin.bridge.run('catalog');
            this.plugin.emit('tags'); this.plugin.emit('selection'); this.plugin.emit('faces-confirmed');
          }
        } catch (error) {
          if (this.closed) this.plugin.fail(error);
          else showHelperProblem(status, error, section => this.plugin.openSettings(section));
        } finally {
          this.plugin.busy = false;
          if (!saved && !this.closed) {
            for (const input of inputs.values()) input.disabled = false;
            sync();
          }
        }
      };
    } catch (error) {
      if (!this.closed) showHelperProblem(status, error, section => this.plugin.openSettings(section), () => this.onOpen());
    }
  }

  onClose() { this.closed = true; this.contentEl.empty(); }
}
