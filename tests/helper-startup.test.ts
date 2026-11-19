import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';

const code = buildSync({entryPoints:['src/bridge.ts'], bundle:true, platform:'node', format:'cjs',
  loader:{'.py':'text'}, write:false}).outputFiles[0].text;
const bundled = {exports:{} as typeof import('../src/bridge')};
new Function('require', 'module', 'exports', code)(createRequire(import.meta.url), bundled, bundled.exports);

test('reconnecting a vault lets the same pane retry and identify the actual missing helper', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'photo-help-'));
  t.after(() => rm(folder, {recursive:true, force:true}));
  const vault = join(folder, 'PICTURES');
  const data = join(vault, 'local-data');
  const settings = {pythonPath:join(folder, 'missing-python')} as import('../src/types').Settings;
  const bridge = new bundled.exports.Bridge(() => settings, data, vault);
  await assert.rejects(bridge.run('advanced-status', {feature:'people'}), {message:/vault “PICTURES”.*try again/i});
  assert.equal(existsSync(vault), false);
  await mkdir(vault);
  await assert.rejects(bridge.run('advanced-results', {feature:'people'}), {section:'advanced', message:/Repair.*People recognition/});
  await assert.rejects(bridge.run('advanced-status', {feature:'people'}), {section:'setup', message:/saved location.*Check helpers/});
});
