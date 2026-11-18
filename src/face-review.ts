import { ItemView, Notice, Setting, WorkspaceLeaf } from 'obsidian';
import { basename } from 'node:path';
import type PhotoWorkspace from './main';

export const faceReviewType = 'photo-workspace-face-review';
interface Face { id: number; key: string; path: string; stamp: string; preview: string }
interface Matches { catalog: string; faces: Face[]; more: boolean }

export class FaceReview extends ItemView {
  private revision = 0;
  private applying = false;
  constructor(leaf: WorkspaceLeaf, private plugin: PhotoWorkspace) { super(leaf); }
  getViewType() { return faceReviewType; }
  getDisplayText() { return 'Review face matches'; }
  getIcon() { return 'users'; }
  async onOpen() { this.contentEl.setText('Open Review face matches from People recognition.'); }
  async onClose() { this.revision++; }

  async openReview(fuzz: number) {
    if (this.applying) return;
    const revision = ++this.revision;
    const collection = this.plugin.connectionKey();
    this.contentEl.empty();
    this.contentEl.createEl('h3', {text:'Review face matches'});
    const chooser = new Setting(this.contentEl).setName('Person');
    const body = this.contentEl.createDiv();
    body.setText('Loading confirmed names…');
    let names: string[];
    try {
      names = await this.plugin.bridge.run<string[]>('advanced-person-names', {feature:'people'});
    } catch (error) {
      if (revision === this.revision) body.setText(String(error) + ' Reopen Review face matches to retry.');
      return;
    }
    if (revision !== this.revision || collection !== this.plugin.connectionKey()) return;
    if (!names.length) {
      body.setText('Confirm a name on a face in People recognition, then reopen this review.');
      return;
    }
    let person = names[0];
    chooser.addDropdown(menu => {
      menu.selectEl.setAttribute('aria-label', 'Person to review');
      for (const name of names) menu.addOption(name, name);
      menu.setValue(person).onChange(value => { person = value; void load(); });
    });
    const load = async (after?: [number,string]) => {
      const token = ++this.revision;
      body.setText('Finding matches…');
      try {
        const result = await this.plugin.bridge.run<Matches>('advanced-face-matches',{feature:'people',name:person,fuzz,after});
        if (token !== this.revision) return;
        if (collection !== this.plugin.connectionKey()) throw new Error('Collection changed. Reopen the review.');
        body.empty();
        if (!result.faces.length) { body.setText('No more matches for ' + person + ' at this fuzziness.'); return; }
        const name = person;
        const selected = new Set(result.faces);
        const last = result.faces[result.faces.length - 1];
        const actions = body.createDiv('pw-face-actions');
        const apply = actions.createEl('button', {cls:'mod-cta'});
        const next = result.more ? actions.createEl('button', {text:'Next matches'}) : null;
        if (next) next.onclick = () => load([last.id,last.key]);
        const status = body.createDiv({attr:{role:'status'}});
        const grid = body.createDiv('pw-face-grid');
        const cards = new Map<Face, HTMLElement>();
        const sync = () => {
          apply.setText('Tag ' + selected.size + (selected.size === 1 ? ' face' : ' faces') + ' as ' + name);
          apply.disabled = this.applying || !selected.size;
        };
        for (const face of result.faces) {
          const card = grid.createEl('label',{attr:{title:face.path}});
          cards.set(face,card);
          card.createEl('img',{attr:{src:'data:image/jpeg;base64,' + face.preview,alt:'Face from ' + basename(face.path),width:'112',height:'112'}});
          const check = card.createEl('input',{type:'checkbox'});
          check.checked = true;
          card.createSpan({text:basename(face.path)});
          check.onchange = () => { if (check.checked) selected.add(face); else selected.delete(face); sync(); };
        }
        sync();
        apply.onclick = async () => {
          if (this.applying || !selected.size) return;
          if (collection !== this.plugin.connectionKey()) { status.setText('Collection changed. Reopen the review.'); return; }
          if (this.plugin.busy || this.plugin.scanning) { new Notice('Wait for the current photo operation to finish, then try again.'); return; }
          this.applying = this.plugin.busy = true;
          sync();
          chooser.controlEl.querySelector('select')!.disabled = true;
          if (next) next.disabled = true;
          const checks = grid.querySelectorAll('input');
          for (const check of checks) check.disabled = true;
          try {
            status.setText('Saving selected faces…');
            const faces = [...selected].map(({id,key,path,stamp}) => ({id,key,path,stamp}));
            const reply = await this.plugin.bridge.run<{saved:number[];errors:{id:number;message:string}[]}>('advanced-apply-faces',
              {feature:'people',catalog:result.catalog,name,faces},
              p => status.setText('Saving photos ' + p.processed + ' / ' + p.total));
            let count = 0;
            for (const face of selected) {
              if (reply.saved.includes(face.id)) { selected.delete(face); cards.get(face)?.remove(); count++; }
            }
            status.setText('Tagged ' + count + (count === 1 ? ' face in ' : ' faces in ') + reply.saved.length + (reply.saved.length === 1 ? ' photo.' : ' photos.'));
            for (const error of reply.errors) status.createDiv({text:basename(result.faces.find(f => f.id === error.id)!.path) + ' — ' + error.message});
            if (reply.saved.length && collection === this.plugin.connectionKey()) {
              this.plugin.catalog = await this.plugin.bridge.run('catalog');
              this.plugin.emit('tags'); this.plugin.emit('faces-confirmed');
            }
          } catch (error) { status.setText(String(error)); }
          finally {
            this.applying = this.plugin.busy = false;
            chooser.controlEl.querySelector('select')!.disabled = false;
            if (next) next.disabled = false;
            for (const check of checks) check.disabled = false;
            sync();
          }
        };
      } catch (error) { if (token === this.revision) body.setText(String(error)); }
    };
    await load();
  }
}
