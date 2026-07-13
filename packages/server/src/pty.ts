import { spawn, type IPty } from 'node-pty';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';

/** A CLI agent (or plain shell) that can occupy a terminal pane. Slipway is
 *  built on the Claude Agent SDK, but the terminal grid is vendor-neutral: any
 *  installed coding CLI can be driven side by side. */
export interface Vendor {
  id: string;
  label: string;
  command: string;
  args: string[];
}

export const VENDORS: Vendor[] = [
  { id: 'shell', label: 'Shell', command: process.env.SHELL || 'bash', args: [] },
  { id: 'claude', label: 'Claude', command: 'claude', args: [] },
  { id: 'codex', label: 'Codex', command: 'codex', args: [] },
  { id: 'cursor', label: 'Cursor', command: 'cursor-agent', args: [] },
  { id: 'opencode', label: 'OpenCode', command: 'opencode', args: [] },
  { id: 'gemini', label: 'Gemini', command: 'gemini', args: [] },
  { id: 'droid', label: 'Droid', command: 'droid', args: [] },
  { id: 'copilot', label: 'Copilot', command: 'copilot', args: [] },
  { id: 'grok', label: 'Grok', command: 'grok', args: [] },
  { id: 'aider', label: 'Aider', command: 'aider', args: [] },
];

const SHELL = process.env.SHELL || 'bash';

/** The environment a pane runs in: the user's login PATH plus Slipway's bundled
 *  Node bin and ~/.local/bin, so CLIs installed in any of those resolve. */
function paneEnv(): NodeJS.ProcessEnv {
  const nodeBin = dirname(process.execPath);
  const local = `${process.env.HOME}/.local/bin`;
  return {
    ...process.env,
    PATH: `${nodeBin}:${local}:${process.env.PATH ?? ''}`,
    TERM: 'xterm-256color',
  };
}

/** Which vendors are actually installed — the grid disables the rest. `command
 *  -v` runs inside a login shell so it sees the same PATH a pane will. */
export function detectTools(): { id: string; label: string; available: boolean }[] {
  const env = paneEnv();
  return VENDORS.map((v) => {
    if (v.id === 'shell') return { id: v.id, label: v.label, available: true };
    let available = false;
    try {
      execFileSync(SHELL, ['-lc', `command -v ${v.command}`], { stdio: 'ignore', env, timeout: 4000 });
      available = true;
    } catch {
      available = false;
    }
    return { id: v.id, label: v.label, available };
  });
}

/** Spawn a pane. A plain shell gets a login shell; a vendor is exec'd inside one
 *  so an uninstalled command fails visibly in the pane instead of silently. */
export function startPty(toolId: string, cwd: string, cols: number, rows: number): IPty {
  const vendor = VENDORS.find((v) => v.id === toolId) ?? VENDORS[0];
  const env = paneEnv();
  const opts = { name: 'xterm-256color', cols: cols || 80, rows: rows || 24, cwd, env };
  if (vendor.id === 'shell') return spawn(SHELL, ['-l'], opts);
  const cmd = [vendor.command, ...vendor.args].join(' ');
  return spawn(SHELL, ['-lc', `exec ${cmd}`], opts);
}
