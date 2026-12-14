import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {folderTree} from '../src/library';

test('build a sparse folder tree with intermediate parents and exclude other libraries', () => {
  const root = resolve('Album');
  const tree = folderTree(root, [root, resolve(root, '..'),resolve(root,'../Album B/Other'),
    resolve(root,'Year/May'), resolve(root,'Year/June'),resolve(root,'.obsidian/cache')]);
  assert.deepEqual([...tree.get('')!], ['Year']);
  assert.deepEqual([...tree.get('Year')!], ['May','June']);
});
