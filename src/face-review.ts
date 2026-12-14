import { showHelperProblem } from './helper-help';
import { ItemView, Notice, Setting, WorkspaceLeaf } from 'obsidian';
import { basename } from 'node:path';
import type PhotoWorkspace from './main';

export const faceReviewType = 'photo-workspace-face-review';
interface Face { id: number; key: string; path: string; stamp: string; preview: string }
interface Matches { catalog: string; faces: Face[]; more: boolean; total: number }

export class FaceReview extends ItemView {
  private revision = 0;
  private applying = false;
  private reviewFuzz?: number;
  constructor(leaf: WorkspaceLeaf, private plugin: PhotoWorkspace) { super(leaf); }
  getViewType() { return faceReviewType; }
  getDisplayText() { return 'Review face matches'; }
  getIcon() { return 'users'; }
  async onOpen() {
    this.contentEl.setText('Open Review face matches from People recognition.');
    this.register(this.plugin.subscribe('photo-visibility', () => {
      if (this.reviewFuzz !== undefined) void this.openReview(this.reviewFuzz, this.contentEl.querySelector('select')?.value);
    }));
  }
  async onClose() { this.revision++; }

  async openReview(fuzz: number, preferredName?: string) {
    if (this.applying) return;
    this.reviewFuzz = fuzz;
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
      if (revision === this.revision) showHelperProblem(body, error, section => this.plugin.openSettings(section), () => this.openReview(fuzz));
      return;
    }
    if (revision !== this.revision || collection !== this.plugin.connectionKey()) return;
    if (!names.length) {
      body.setText('Confirm a name on a face in People recognition, then reopen this review.');
      return;
    }
    let person = preferredName && names.includes(preferredName) ? preferredName : names[0];
    chooser.addDropdown(menu => {
      menu.selectEl.setAttribute('aria-label', 'Person to review');
      for (const name of names) menu.addOption(name, name);
      menu.setValue(person).onChange(value => { person = value; void load(); });
    });
    const countLabel = chooser.controlEl.createSpan({cls:'pw-face-count', attr:{role:'status',title:'Faces awaiting review at the current match fuzziness'}});
    const showCount = (n: number) => countLabel.setText(n.toLocaleString() + (n === 1 ? ' matching face' : ' matching faces'));
    const load = async (after?: [number,string], summary = '') => {
      const token = ++this.revision;
      countLabel.setText('Counting…');
      body.setText('Finding matches…');
      try {
        const result = await this.plugin.bridge.run<Matches>('advanced-face-matches',{feature:'people',name:person,fuzz,after});
        if (token !== this.revision) return;
        if (collection !== this.plugin.connectionKey()) throw new Error('Collection changed. Reopen the review.');
        let total = result.total;
        showCount(total);
        body.empty();
        if (summary) body.createEl('p', {text:summary,attr:{role:'status'}});
        this.contentEl.scrollTop = 0;
        if (!result.faces.length) { body.createDiv({text:'No more matches for ' + person + ' at this fuzziness.'}); return; }
        const name = person;
        const selected = new Set(result.faces);
        const last = result.faces[result.faces.length - 1];
        body.createEl('small', {text:'Click a face, then Shift-click another to check or uncheck the whole range.'});
        const actions = body.createDiv('pw-face-actions');
        const topApply = actions.createEl('button', {cls:'mod-cta'});
        const next = result.more ? actions.createEl('button', {text:'Next matches'}) : null;
        if (next) next.onclick = () => load([last.id,last.key]);
        const status = body.createDiv({attr:{role:'status'}});
        const progress = body.createDiv('pw-face-progress');
        progress.hidden = true;
        const progressText = progress.createSpan({attr:{role:'status'}});
        const bar = progress.createEl('progress', {attr:{'aria-label':'Face tagging progress'}});
        const grid = body.createDiv('pw-face-grid');
        const bottomApply = body.createDiv('pw-face-actions').createEl('button', {cls:'mod-cta'});
        const cards = new Map<Face, HTMLElement>();
        const boxes = new Map<Face, HTMLInputElement>();
        const saved = new Set(result.faces);
        let anchor: Face | undefined;
        let pending = false;
        const sync = () => {
          const locked = this.applying || pending;
          const text = selected.size ? 'Tag ' + selected.size + (selected.size === 1 ? ' face' : ' faces') + ' as ' + name : 'Continue without tagging';
          for (const button of [topApply, bottomApply]) {
            button.setText(text);
            button.disabled = locked;
          }
          if (next) next.disabled = locked;
          chooser.controlEl.querySelector('select')!.disabled = locked;
        };
        const setChecked = (face: Face, checked: boolean) => {
          if (checked) selected.add(face); else selected.delete(face);
          boxes.get(face)!.checked = checked;
        };
        const saveSelection = async () => {
          if (pending) return;
          pending = true; sync();
          try {
            // Clicks can continue during a save. Only send the changes still needed after each write.
            while (true) {
              const changes = [...boxes.keys()].filter(face => selected.has(face) !== saved.has(face));
              if (!changes.length) break;
              const checked = selected.has(changes[0]);
              const group = changes.filter(face => selected.has(face) === checked);
              try {
                if (collection !== this.plugin.connectionKey()) throw new Error('Collection changed. Reopen the review.');
                await this.plugin.bridge.run('advanced-face-exclusion', {
                  feature:'people', catalog:result.catalog, name, excluded:!checked,
                  faces:group.map(({id,key,path}) => ({id,key,path}))
                });
              } catch (error) {
                for (const face of group) setChecked(face, saved.has(face));
                showHelperProblem(status, error, section => this.plugin.openSettings(section));
                continue;
              }
              for (const face of group) {
                if (checked) saved.add(face); else saved.delete(face);
              }
              total += checked ? group.length : -group.length;
              if (token === this.revision) showCount(total);
              this.plugin.emit('face-exclusions-changed');
            }
          } finally { pending = false; sync(); }
        };
        for (const face of result.faces) {
          const card = grid.createEl('label',{attr:{title:face.path}});
          cards.set(face,card);
          card.createEl('img',{attr:{src:'data:image/jpeg;base64,' + face.preview,alt:'Face from ' + basename(face.path),width:'112',height:'112'}});
          const check = card.createEl('input',{type:'checkbox'});
          check.checked = true;
          card.createSpan({text:basename(face.path)});
          boxes.set(face, check);
          let labelShift = false;
          card.onclick = event => {
            // A click on a photo or filename activates its checkbox through the label.
            if (event.target !== check) { labelShift = event.shiftKey; return; }
            const extend = event.shiftKey || labelShift;
            labelShift = false;
            if (extend && anchor && boxes.has(anchor)) {
              const start = result.faces.indexOf(anchor), end = result.faces.indexOf(face);
              const checked = selected.has(anchor);
              for (const item of result.faces.slice(Math.min(start,end), Math.max(start,end) + 1)) {
                if (boxes.has(item)) setChecked(item, checked);
              }
            } else {
              anchor = face;
              setChecked(face, check.checked);
            }
            sync();
            void saveSelection();
          };
        }
        sync();
        const submit = async () => {
          if (this.applying || pending) return;
          if (collection !== this.plugin.connectionKey()) { status.setText('Collection changed. Reopen the review.'); return; }
          if (!selected.size) { await load(); return; }
          if (this.plugin.busy || this.plugin.scanning) { new Notice('Wait for the current photo operation to finish, then try again.'); return; }
          this.applying = this.plugin.busy = true;
          sync();
          let completed = '';
          const checks = grid.querySelectorAll('input');
          for (const check of checks) check.disabled = true;
          try {
            status.empty();
            const update = (processed: number, batchSize: number, failed: number) => {
              const text = (processed - failed) + ' of ' + batchSize + (batchSize === 1 ? ' face tagged' : ' faces tagged') +
                (failed ? ' · ' + failed + ' failed' : '');
              bar.max = batchSize;
              bar.value = processed;
              bar.setAttribute('aria-valuetext', text);
              progressText.setText(text);
              this.plugin.setFaceTagStatus(text);
            };
            update(0, selected.size, 0);
            progress.hidden = false;
            const faces = [...selected].map(({id,key,path,stamp}) => ({id,key,path,stamp}));
            const reply = await this.plugin.bridge.run<{saved:number[];errors:{id:number;message:string}[]}>('advanced-apply-faces',
              {feature:'people',catalog:result.catalog,name,faces},
              p => update(p.processed, p.total, p.errors));
            let count = 0;
            for (const face of selected) {
              if (reply.saved.includes(face.id)) { selected.delete(face); boxes.delete(face); cards.get(face)?.remove(); count++; }
            }
            total -= count;
            if (token === this.revision) showCount(total);
            const message = (this.plugin.settings.deferTags ? 'Queued tags for ' : 'Tagged ') + count + (count === 1 ? ' face in ' : ' faces in ') + reply.saved.length + (reply.saved.length === 1 ? ' photo.' : ' photos.');
            status.setText(message);
            for (const error of reply.errors) status.createDiv({text:basename(result.faces.find(f => f.id === error.id)!.path) + ' — ' + error.message});
            if (reply.saved.length && collection === this.plugin.connectionKey()) {
              const refreshing = message + ' Updating photo library…';
              progressText.setText(refreshing);
              this.plugin.setFaceTagStatus(refreshing);
              this.plugin.catalog = await this.plugin.bridge.run('catalog');
              this.plugin.emit('tags'); this.plugin.emit('selection'); this.plugin.emit('faces-confirmed');
              if (reply.errors.length && token === this.revision) {
                const recount = await this.plugin.bridge.run<Matches>('advanced-face-matches',{feature:'people',name,fuzz,countOnly:true});
                total = recount.total;
                if (token === this.revision) showCount(total);
              }
            }
            if (!reply.errors.length) completed = message;
          } catch (error) { showHelperProblem(status, error, section => this.plugin.openSettings(section)); }
          finally {
            progress.hidden = true;
            this.plugin.setFaceTagStatus('');
            this.applying = this.plugin.busy = false;
            for (const check of checks) check.disabled = false;
            sync();
          }
          if (completed && token === this.revision && collection === this.plugin.connectionKey()) {
            await load(undefined, completed);
          }
        };
        topApply.onclick = bottomApply.onclick = submit;
      } catch (error) { if (token === this.revision) { countLabel.empty(); showHelperProblem(body, error, section => this.plugin.openSettings(section), () => load(after, summary)); } }
    };
    await load();
  }
}
