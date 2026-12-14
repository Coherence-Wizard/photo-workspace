import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { clearTimeout, setTimeout } from 'node:timers';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { basename, join, parse } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { HelperProblem } from './helper-help';
import baseSource from './bridge.py';
import advancedSource from './advanced.py';
const bridgeSource = baseSource.replace("if __name__ == '__main__':", () => advancedSource + "\nif __name__ == '__main__':");
import type { Settings } from './types';

export class Bridge {
  online = false;
  private probeChild?: ChildProcessWithoutNullStreams;
  get previousCache(): string | undefined { return this.settings().legacyThumbnails; }
  private children = new Set<ChildProcessWithoutNullStreams>();
  private python = '';
  private helper: Promise<string> | null = null;
  constructor(private settings: () => Settings, readonly dataDir: string, private vaultDir: string) {}

  async run<T>(action: string, payload: Record<string, unknown> = {}, progress?: (value: { processed: number; total: number; errors: number }) => void, signal?: AbortSignal): Promise<T> {
    if (action === 'probe' && this.probeChild) throw new Error('Waiting for the photo drive.');
    const configured = this.settings().pythonPath;
    this.checkVault();
    let helper: string;
    try {
      helper = await (this.helper ??= this.prepareHelper());
      if (!existsSync(helper)) helper = await (this.helper = this.prepareHelper());
    } catch (error) {
      this.helper = null;
      this.checkVault();
      throw error;
    }
    const advancedPython = join(this.dataDir, 'advanced', 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const advanced = action.startsWith('advanced-') && !['advanced-install','advanced-status'].includes(action);
    const defaults = process.platform === 'win32' ? ['python', 'python3'] : ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', 'python3'];
    const candidates = advanced ? [advancedPython] : configured ? [configured] : [...new Set([this.python, ...defaults].filter(Boolean))];
    for (const command of candidates) {
      try {
        const result = await this.execute<T>(command, helper, { action, online: this.online, settings: this.settings(), dataDir: this.dataDir, ...payload }, progress, signal);
        if (command !== advancedPython) this.python = command;
        return result;
      } catch (error) {
        this.checkVault();
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (advanced) {
      const tool = ({people:'People recognition',semantic:'Semantic search',duplicates:'Duplicate wizard'} as Record<string,string>)[String(payload.feature)] || 'this tool';
      throw new HelperProblem('The helper for ' + tool + ' is unavailable. Open setup instructions, then choose Repair (or Set up) next to ' + tool + '. When it says Ready, try again.', 'advanced');
    }
    if (configured) throw new HelperProblem('Obsidian could not find Python at the saved location. Open setup instructions, clear the Python executable field to use automatic detection, then click Check helpers.', 'setup');
    throw new HelperProblem('Obsidian could not find Python. Open setup instructions, follow “1. Install Python,” then restart Obsidian and click Check helpers.', 'setup');
  }

  private checkVault(): void {
    if (existsSync(this.vaultDir)) return;
    const drive = process.platform === 'darwin' ? this.vaultDir.match(/^\/Volumes\/([^/]+)/)?.[1]
      : process.platform === 'win32' ? parse(this.vaultDir).root : undefined;
    const manager = process.platform === 'darwin' ? 'Finder' : process.platform === 'win32' ? 'File Explorer' : 'your file manager';
    const next = drive ? 'Connect or unlock “' + drive + '”, then open the vault folder in ' + manager
      : 'Open the vault folder in ' + manager + '. If it is on another drive, connect and unlock that drive';
    throw new HelperProblem('Obsidian can’t reach the vault “' + basename(this.vaultDir) + '”. ' + next + ' and try again.');
  }

  private async prepareHelper(): Promise<string> {
    const directory = join(this.dataDir, 'runtime');
    await mkdir(directory, { recursive: true });
    const hash = createHash('sha256').update(bridgeSource).digest('hex').slice(0, 16);
    const target = join(directory, `bridge-${hash}.py`);
    const temporary = join(directory, `${randomUUID()}.tmp`);
    await writeFile(temporary, bridgeSource, { mode: 0o600 });
    await rename(temporary, target);
    return target;
  }
  private execute<T>(command: string, helper: string, request: Record<string, unknown>, progress?: (value: { processed: number; total: number; errors: number }) => void, signal?: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, [helper], { stdio: 'pipe', windowsHide: true, signal });
      this.children.add(child);
      if (request.action === 'probe') {
        this.probeChild = child;
        child.once('close', () => { if (this.probeChild === child) this.probeChild = undefined; });
      }
      let out = '', err = '', settled = false;
      const finish = (error?: Error, value?: T) => {
        if (settled) return;
        settled = true; clearTimeout(timer); this.children.delete(child);
        if (error) reject(error); else resolve(value as T);
      };
      const timer = setTimeout(() => { child.kill(); finish(new Error('The local photo operation timed out. Refresh to recover any completed writes.')); }, request.action === 'probe' ? 9000 : ['scan','advanced-install','advanced-scan'].includes(String(request.action)) ? 7_200_000 : ['write','advanced-apply-faces','recover','catalog','pixel-state'].includes(String(request.action)) ? 600_000 : 120_000);
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        if (out.length > 100 * 1024 * 1024) { child.kill(); finish(new Error('Local response exceeded its size limit.')); }
      });
      let progressBuffer = '';
      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8'); err = (err + text).slice(-8000); progressBuffer += text;
        const lines = progressBuffer.split('\n'); progressBuffer = lines.pop() ?? '';
        for (const line of lines) if (line.startsWith('PW_PROGRESS ')) {
          let update;
          try { update = JSON.parse(line.slice(12)); }
          catch { continue; }
          if (settled) continue;
          if (request.action === 'advanced-apply-faces') timer.refresh();
          progress?.(update);
        }
      });
      child.on('error', finish);
      child.on('close', code => {
        if (code !== 0) return finish(new Error(err || 'The local helper stopped unexpectedly.'));
        try {
          const response = JSON.parse(out);
          if (!response.ok) finish(new Error(response.error));
          else finish(undefined, response.result as T);
        } catch { finish(new Error(err || 'The local helper returned an invalid response.')); }
      });
      child.stdin.on('error', error => finish(error));
      child.stdin.end(JSON.stringify(request));
    });
  }

  stop(): void { for (const child of this.children) child.kill(); this.children.clear(); }
}
