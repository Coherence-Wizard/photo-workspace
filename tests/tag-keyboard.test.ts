import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';

test('tag entry queues with Enter and commits only on a second empty-field Enter', () => {
  let input: any, suggestion: any, focused = false;
  const element = (type?: string): any => {
    const el: any = { value:'', events:{} as any, empty(){}, setText(){}, focus(){focused=true;}, createDiv(){return element();}, createEl(tag: string){const child=element(tag); if(tag==='input') input=child; return child;}, addEventListener(name:string,fn:any){el.events[name]=fn;} };
    return el;
  };
  class Modal { titleEl=element(); contentEl=element(); closed=false; enter:any; scope={register:(_:any,key:string,fn:any)=>{if(key==='Enter')this.enter=fn;}}; constructor(_:unknown){} close(){this.closed=true;(this as any).onClose();} }
  class Suggest { constructor(_:any,__:any){suggestion=this;} setValue(v:string){input.value=v;} close(){} }
  class Setting { constructor(_:any){} addButton(fn:any){const c:any={}; for(const k of ['setButtonText','onClick','setCta'])c[k]=()=>c;fn(c);return this;} }
  const code=buildSync({entryPoints:['src/main.ts'],bundle:true,platform:'node',format:'cjs',external:['obsidian','electron'],loader:{'.py':'text'},write:false}).outputFiles[0].text;
  const module={exports:{} as any}, nativeRequire=createRequire(import.meta.url);
  new Function('require','module','exports',code)((name:string)=>name==='obsidian'?{Modal,AbstractInputSuggest:Suggest,Setting,Plugin:class{},PluginSettingTab:class{},ItemView:class{},Notice:class{},SuggestModal:class{}}:name==='electron'?{shell:{}}:nativeRequire(name),module,module.exports);
  const writes:any[]=[];
  const plugin={app:{},catalog:{key:'a'},activeBrowser:{selected:new Set([17]),contentEl:{focus(){focused=true;}}},availableTags:()=>['Art'],fail(e:unknown){throw e;},apply(p:any,ids:any){writes.push({p,ids});}};
  const dialog=new module.exports.TagPrompt(plugin);dialog.onOpen();
  const enter=(overrides={})=>({key:'Enter',repeat:false,isComposing:false,preventDefault(){},stopImmediatePropagation(){},...overrides});
  input.events.keydown(enter());assert.equal(dialog.closed,false);assert.equal(writes.length,0);
  input.value='ar';suggestion.selectSuggestion('Art');assert.equal(input.value,'');assert.equal(writes.length,0);
  input.events.keydown(enter({isComposing:true}));assert.equal(writes.length,0);
  input.value='Places/Coast, Travel';dialog.enter(enter());assert.equal(input.value,'');assert.equal(writes.length,0);
  input.events.keydown(enter());assert.deepEqual(writes,[{p:{addTags:['Art','Places/Coast','Travel']},ids:[17]}]);assert.equal(dialog.closed,true);assert.equal(focused,true);
});

test('batch mode keeps browsing available and applies each pending file once from the toolbar', async () => {
  const code = buildSync({
    stdin: {contents: "export {default as Plugin} from './src/main'; export {BrowserView} from './src/views';", resolveDir:process.cwd()},
    bundle:true, platform:'node', format:'cjs', external:['obsidian','electron'], loader:{'.py':'text'}, write:false,
  }).outputFiles[0].text;
  const module = {exports:{} as any}, native = createRequire(import.meta.url);
  const obsidian = {Plugin:class{}, ItemView:class{}, PluginSettingTab:class{}, Modal:class{}, Notice:class{},
    AbstractInputSuggest:class{}, SuggestModal:class{}};
  new Function('require','module','exports',code)((name:string) => name === 'obsidian' ? obsidian :
    name === 'electron' ? {} : native(name),module,module.exports);
  const plugin = new module.exports.Plugin();
  assert.equal(plugin.settings.deferTags, false);
  plugin.settings.writesEnabled = true;
  plugin.settings.deferTags = true;
  plugin.catalog = {key:'demo', tagCounts:{}, tagDrafts:{}, tags:[]};
  const view = plugin.activeBrowser = new module.exports.BrowserView({}, plugin);
  view.photos = [{id:1,tags:[]},{id:2,tags:[]}];
  view.updatePhoto = () => {};
  let label = '', click: () => void;
  view.toolbar = {
    querySelector: () => null,
    createDiv: () => ({
      createSpan: ({text}: {text:string}) => {label = text;},
      createEl: (_: string, options: any) => {
        assert.equal(options.text, 'Apply metadata');
        return {addClass() {}, addEventListener(_:string, fn:()=>void) {click = fn;}};
      },
    }),
  };
  const writes: number[][] = [];
  plugin.bridge = {online:true, async run(action: string, request: any) {
    if (action === 'queue-tags') return request.ids.map((id:number) => {
      const before = plugin.catalog.tagDrafts[id] ?? [];
      return {id, before, tags:[...before, ...request.patch.addTags], queued:true};
    });
    if (action === 'write') {
      assert.equal(request.applyDrafts, true);
      writes.push(request.ids);
      return {successes:request.ids.map((id:number) => ({id, metadata:{tags:[]}})),errors:[]};
    }
    if (action === 'catalog') return plugin.catalog;
    throw Error(action);
  }};
  const first = plugin.apply({addTags:['Places/Coast']}, [1, 2]);
  assert.equal(plugin.busy, false);
  await Promise.all([first, plugin.apply({addTags:['Places/Forest']}, [1])]);
  assert.equal(plugin.catalog.tagCounts.Places, 2);
  assert.equal(plugin.pendingFiles, 2);
  assert.deepEqual(writes, []);
  for (const mode of ['preview', 'grid']) {
    view.mode = mode;
    view.renderPendingTags();
    assert.equal(label, '2 files pending');
  }
  click!();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, [[1,2]]);
  assert.equal(plugin.pendingFiles, 0);
});


test('Apply metadata follows all grid and preview controls after render and draft updates', () => {
  const code = buildSync({entryPoints:['src/views.ts'], bundle:true, platform:'node', format:'cjs',
    external:['obsidian','electron'], loader:{'.py':'text'}, write:false}).outputFiles[0].text;
  const mod = {exports:{} as any}, native = createRequire(import.meta.url);
  const obsidian = {Plugin:class{},ItemView:class{},PluginSettingTab:class{},Modal:class{},
    AbstractInputSuggest:class{},SuggestModal:class{}};
  new Function('require','module','exports',code)((name:string) => name === 'obsidian' ? obsidian :
    name === 'electron' ? {} : native(name), mod, mod.exports);
  const plugin = {online:true, pendingFiles:2, settings:{thumbnailSize:180, luckyUndo:{}}};
  const view = new mod.exports.BrowserView({}, plugin);
  const order: string[] = [];
  const el = {addClass(){}, addEventListener(){}, createEl(){return el;}, setText(){}};
  view.toolbar = {
    empty(){order.length=0;},
    querySelector(){return order.includes('batch') ? {remove(){order.splice(order.indexOf('batch'),1);}} : null;},
    createEl(type:string, options:any){order.push(options?.text ?? type);return el;},
    createSpan(){order.push('span');return el;},
    createDiv(){order.push('batch');return {...el,createSpan(){}};},
  };
  for (const mode of ['grid','preview']) {
    view.mode = mode;
    view.renderToolbar();
    const expected = [mode === 'grid' ? 'Undo metadata' : 'Lucky', 'batch'];
    assert.deepEqual(order.slice(-2),expected);
    view.renderPendingTags();
    assert.deepEqual(order.slice(-2),expected);
    assert.equal(order.filter(x=>x==='batch').length,1);
    plugin.pendingFiles = 0;
    view.renderPendingTags();
    assert.ok(!order.includes('batch'));
    plugin.pendingFiles = 2;
  }
});
