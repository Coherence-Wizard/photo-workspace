import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';

function loadViews(overrides: Record<string, unknown> = {}) {
  const doc = {}, handlers: any[] = [];
  const element = (): any => ({ ownerDocument: doc, addClass() {}, createDiv: element, createEl: element, setAttribute() {}, querySelectorAll: () => [], querySelector: () => null, focus() {} });
  class ItemView {
    contentEl = element(); app = {};
    register() {} registerEvent() {} registerDomEvent(target: any, type: string, callback: any) { handlers.push({ target, type, callback }); }
  }
  const code = buildSync({ entryPoints: ['src/views.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['obsidian', 'electron'], loader: { '.py': 'text' }, write: false }).outputFiles[0].text;
  const module = { exports: {} as any }, native = createRequire(import.meta.url);
  new Function('require', 'module', 'exports', code)((name: string) => name === 'obsidian' ? { ItemView, Plugin: class {}, PluginSettingTab: class {}, Modal: class {}, AbstractInputSuggest: class {}, SuggestModal: class {}, ...overrides } : name === 'electron' ? {} : native(name), module, module.exports);
  return { View: module.exports.BrowserView, handlers, doc };
}

test('thumbnail arrows select, extend selection and load the next page; T opens tags', async () => {
  const { View, handlers } = loadViews(); let tags = 0;
  const plugin: any = { settings: { recipes: {} }, subscribe: () => () => {}, emit() {}, tagPrompt() { tags++; } };
  const view = new View({}, plugin); view.renderToolbar = view.renderFooter = () => {};
  await view.onOpen();
  view.photos = [{ id: 1 }, { id: 2 }]; view.selected = new Set([1]); view.current = view.photos[0];
  view.grid = { querySelectorAll: () => [], querySelector: () => ({ focus() {}, scrollIntoView() {} }) };
  await view.navigate(1); assert.deepEqual([...view.selected], [2]); assert.equal(view.current.id, 2);
  view.hasMore = true; view.loadMore = async () => { view.photos.push({ id: 3 }); view.hasMore = false; };
  await view.navigate(1, true); assert.deepEqual([...view.selected], [2, 3]); assert.equal(view.current.id, 3);
  const keydown = handlers.find(h => h.target === view.contentEl).callback;
  keydown({ key: 't', target: { closest: () => null }, preventDefault() {} }); assert.equal(tags, 1);
  keydown({ key: 't', target: { closest: () => ({}) }, preventDefault() {} }); assert.equal(tags, 1);
});

test('Delete and Backspace confirm the photo selection only in the focused photo pane', async () => {
  const { View, handlers } = loadViews();
  const requests: number[][] = [];
  const plugin = { settings: {recipes:{}}, subscribe: () => () => {}, emit() {}, deletePhotos(ids: number[]) { requests.push(ids); } };
  const view = new View({}, plugin);
  view.renderToolbar = view.renderFooter = () => {};
  await view.onOpen();
  const handle = handlers.find(h => h.target === view.contentEl).callback;
  const press = (key: string, options = {}) => handle({
    key, target: {closest: () => null}, preventDefault() {}, stopPropagation() {}, ...options
  });
  view.selected = new Set([2, 4]);
  press('Delete');
  view.mode = 'preview'; view.selected = new Set([4]);
  press('Backspace');
  for (const options of [{repeat:true}, {metaKey:true}, {ctrlKey:true}, {shiftKey:true}, {altKey:true},
    {isComposing:true}, {defaultPrevented:true}, {target:{closest:() => ({})}}]) press('Delete', options);
  view.selected.clear(); press('Backspace');
  assert.deepEqual(requests, [[2, 4], [4]]);
});

test('save and undo shortcuts are scoped to photo panes and preserve text-field undo', async () => {
  const { View, handlers, doc } = loadViews();
  const plugin: any = { settings: { recipes: {} }, subscribe: () => () => {}, emit() {} };
  const view = new View({}, plugin); view.renderToolbar = view.renderFooter = () => {};
  await view.onOpen(); let saved = 0, undone = 0, redone = 0;
  view.saveEdits = async () => { saved++; }; view.undoEdit = async () => { undone++; }; view.redoRecipe = () => { redone++; };
  const callback = handlers.find(h => h.target === doc).callback;
  const event = (key: string, text = false, shiftKey = false) => ({ key, ctrlKey: true, shiftKey, target: { closest: (selector: string) => selector === '.pw-view' ? {} : selector.startsWith('textarea') && text ? {} : null }, preventDefault() {}, stopImmediatePropagation() {} });
  callback(event('s')); callback(event('z')); callback(event('z', false, true));
  assert.deepEqual([saved, undone, redone], [1, 1, 1]);
  callback(event('z', true)); assert.equal(undone, 1);
  plugin.busy = true; callback(event('s')); assert.equal(saved, 1);
});


test('Identify people in grid and preview reviews only the clicked photo and saves edited names on confirmation', async () => {
  let choose: () => void, opened: Promise<void>, save: any;
  const inputs: any[] = [];
  const el = (): any => ({
    empty() {}, setText() {}, addEventListener() {}, createSpan: el, createDiv: el,
    createEl(tag: string, options: any) {
      const child = el();
      if (tag === 'input') inputs.push(child);
      if (options.text === 'Save names') save = child;
      return child;
    }
  });
  class Modal {
    titleEl = el(); contentEl = el();
    open() { opened = (this as any).onOpen(); }
    close() { (this as any).onClose(); }
  }
  class Menu {
    addItem(build: any) {
      let title = '';
      const item = {setTitle(s: string) {title = s; return item;}, setDisabled() {return item;}, setIcon() {return item;},
        onClick(fn: () => void) {if (title === 'Identify people') choose = fn; return item;}};
      build(item); return this;
    }
    addSeparator() {return this;} showAtMouseEvent() {}
  }
  const {View} = loadViews({Modal, Menu, Notice:class {}});
  const calls: any[] = [];
  const photo = {id:2, path:'/fixture/two.jpg', name:'two.jpg', tags:[]};
  const catalog = {key:'fixture'};
  const plugin = {app:{}, settings:{writesEnabled:true}, catalog, emit() {}, bridge:{async run(action: string, payload: any) {
    calls.push({action, payload});
    if (action === 'advanced-identify-photo') return {stamp:'test',faces:[
      {key:'a',guess:'Suggestion',preview:''},{key:'b',guess:'',preview:''}]};
    if (action === 'photo') return photo;
    if (action === 'catalog') return catalog;
    return true;
  }}};
  const view = new View({},plugin);
  view.updatePhoto = () => {};
  view.selected = new Set([1,2]);
  for (const mode of ['grid','preview']) {
    view.mode = mode; calls.length = inputs.length = 0;
    view.photoMenu({preventDefault() {}},photo); choose!(); await opened!;
    assert.deepEqual(calls.map(c => c.action), ['advanced-status','advanced-identify-photo']);
    assert.equal(calls[1].payload.id,2);
    assert.equal(inputs[0].value,'Suggestion');
    inputs[0].value = 'Reviewed';
    await save.onclick();
    assert.deepEqual(calls[2], {action:'advanced-confirm-photo',payload:{
      feature:'people',id:2,path:photo.path,catalog:'fixture',stamp:'test',names:{a:'Reviewed'}
    }});
  }
});

test('offscreen thumbnails keep loading at rest and a scroll can start visible reads immediately', async () => {
  const { View } = loadViews();
  const view = new View({}, {});
  view.grid = { getBoundingClientRect: () => ({top: 0, bottom: 100, height: 100, width: 200}) };
  const tiles = Array.from({length: 6}, (_, index) => ({
    dataset: {index: String(index)}, isConnected: true,
    getBoundingClientRect: () => ({top: 0, bottom: 50}), querySelector: () => null,
  }));
  view.photos = tiles.map((_, id) => ({id}));
  tiles.forEach((tile, index) => view.pendingTiles.set(index, tile));
  const started: number[] = [], finish = new Map<number, () => void>();
  view.thumbnails = {get: ({id}: {id: number}) => new Promise<string>(resolve => {
    started.push(id);
    finish.set(id, () => resolve('blob:test'));
  })};
  const tick = () => new Promise(resolve => setImmediate(resolve));

  view.loadVisibleThumbnails();
  assert.deepEqual(started, [0]);
  view.nearbyTiles.add(tiles[3]); view.nearbyTiles.add(tiles[4]);
  view.loadVisibleThumbnails();
  assert.deepEqual(started, [0, 3, 4]);
  finish.get(0)!(); await tick();
  assert.deepEqual(started, [0, 3, 4, 1]);
  finish.get(1)!(); await tick();
  assert.deepEqual(started, [0, 3, 4, 1, 2]);
  view.mode = 'preview';
  for (const id of [2, 3, 4]) finish.get(id)!();
  await tick();
  assert.equal(started.length, 5);
  view.mode = 'grid';
  view.loadVisibleThumbnails();
  finish.get(5)!(); await tick();
  assert.equal(view.pendingTiles.size, 0);
  assert.equal(view.readingTiles, 0);
});
