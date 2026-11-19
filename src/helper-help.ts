export type HelpSection = 'setup' | 'advanced';

export class HelperProblem extends Error {
  constructor(message: string, readonly section?: HelpSection) { super(message); }
}

export function showHelperProblem(el: HTMLElement, error: unknown, settings: (section: HelpSection) => void, retry?: () => void): void {
  el.setText(error instanceof Error ? error.message : String(error));
  const section = error instanceof HelperProblem ? error.section : undefined;
  if (!section && !retry) return;
  const actions = el.createSpan({cls:'pw-helper-actions'});
  if (section) actions.createEl('button', {text:'Open setup instructions'}).onclick = () => settings(section);
  if (retry) actions.createEl('button', {text:'Try again'}).onclick = retry;
}
