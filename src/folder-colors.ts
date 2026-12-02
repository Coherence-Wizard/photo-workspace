import { Modal, Setting } from 'obsidian';
import type PhotoWorkspace from './main';

const palette = {
  Red: '#dc5252', Orange: '#dd8649', Yellow: '#c8a735', Green: '#5ba363',
  Cyan: '#42a6ac', Blue: '#578dd2', Purple: '#9b74cf', Pink: '#ce74a1',
};

export class FolderColorPicker extends Modal {
  constructor(private plugin: PhotoWorkspace, private path: string, private label: string) {
    super(plugin.app);
  }

  onOpen(): void {
    this.setTitle(`Folder color · ${this.label}`);
    const current = this.plugin.settings.folderColors['/' + this.path];
    const colors = this.contentEl.createDiv('pw-folder-palette');
    for (const [name, hex] of Object.entries(palette)) {
      const button = colors.createEl('button', { text: name, attr: { 'aria-pressed': String(current === hex) } });
      const swatch = button.createSpan({ cls: 'pw-folder-swatch' });
      swatch.style.backgroundColor = hex;
      button.prepend(swatch);
      button.onclick = () => this.choose(hex);
    }
    let custom = current ?? palette.Blue;
    new Setting(this.contentEl).setName('Custom color')
      .addColorPicker(picker => picker.setValue(custom).onChange(color => { custom = color; }))
      .addButton(button => button.setButtonText('Apply').onClick(() => this.choose(custom)));
    new Setting(this.contentEl).addButton(button => button.setButtonText('Use theme default')
      .setDisabled(!current).onClick(() => this.choose(null)));
  }

  private choose(color: string | null): void {
    const key = '/' + this.path;
    if (color) this.plugin.settings.folderColors[key] = color;
    else delete this.plugin.settings.folderColors[key];
    this.plugin.emit('folder-colors');
    void this.plugin.save().catch(error => this.plugin.fail(error));
    this.close();
  }
}
