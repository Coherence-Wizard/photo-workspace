import assert from 'node:assert/strict';
import test from 'node:test';
import type { FileSystemAdapter, Plugin } from 'obsidian';
import { trackVaultStartup } from '../src/vault-startup';

test('only completed startup discoveries report progress and the listener is removed at readiness', t => {
  let time = 0, reports = 0, removals = 0;
  t.mock.method(performance, 'now', () => time);
  let discover: (() => void) | undefined, ready!: () => void, unload!: () => void;
  const vault = {
    on(_event: string, cb: () => void) { discover = cb; return cb; },
    offref(cb: () => void) { assert.equal(cb, discover); discover = undefined; removals++; },
  };
  const plugin = { app: { vault, workspace: { layoutReady: false, onLayoutReady(cb: () => void) { ready = cb; } } },
    register(cb: () => void) { unload = cb; } } as unknown as Plugin;
  trackVaultStartup(plugin, {} as FileSystemAdapter);
  assert.equal(discover, undefined);
  trackVaultStartup(plugin, { thingsHappening() { reports++; } } as unknown as FileSystemAdapter);
  discover!(); time = 65_000;
  assert.equal(reports, 0);
  discover!(); discover!();
  assert.equal(reports, 1);
  ready(); unload();
  assert.equal(discover, undefined);
  assert.equal(removals, 1);
});
