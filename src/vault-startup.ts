import type { FileSystemAdapter, Plugin } from 'obsidian';

export function trackVaultStartup(plugin: Plugin, adapter: FileSystemAdapter): void {
  const { vault, workspace } = plugin.app;
  // Obsidian's desktop adapter resets its inactivity timeout when a directory
  // listing returns. File reads from that listing can keep completing for much longer.
  const fs = adapter as FileSystemAdapter & { thingsHappening?: () => void };
  if (workspace.layoutReady || typeof fs.thingsHappening !== 'function') return;
  let lastProgress = performance.now();
  const ref = vault.on('create', () => {
    const now = performance.now();
    if (now - lastProgress < 10_000) return;
    lastProgress = now;
    fs.thingsHappening?.();
  });
  let listening = true;
  const stop = () => {
    if (listening) vault.offref(ref);
    listening = false;
  };
  plugin.register(stop);
  workspace.onLayoutReady(stop);
}
