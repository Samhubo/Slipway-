import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { getUsageFor, type UsageData } from './usage.js';

const ACCOUNTS_ROOT = join(homedir(), '.config', 'slipway', 'accounts');

export interface Account {
  name: string;
  configDir: string | null; // null = the machine's default Claude login
  loggedIn: boolean;
  usage: UsageData | null;
}

const credsPath = (dir: string) => join(dir, '.credentials.json');

export async function listAccounts(): Promise<Account[]> {
  const accounts: Account[] = [
    {
      name: 'default',
      configDir: null,
      loggedIn: true, // whatever auth the environment already has (OAuth or API key)
      usage: await getUsageFor(join(homedir(), '.claude', '.credentials.json')),
    },
  ];
  if (existsSync(ACCOUNTS_ROOT)) {
    for (const name of readdirSync(ACCOUNTS_ROOT).sort()) {
      const dir = join(ACCOUNTS_ROOT, name);
      const loggedIn = existsSync(credsPath(dir));
      accounts.push({
        name,
        configDir: dir,
        loggedIn,
        usage: loggedIn ? await getUsageFor(credsPath(dir)) : null,
      });
    }
  }
  return accounts;
}

export function accountConfigDir(name: string): string | null {
  if (name === 'default') return null;
  const dir = join(ACCOUNTS_ROOT, name);
  return existsSync(dir) ? dir : null;
}

export function createAccount(name: string): { name: string; command: string } {
  if (!/^[a-z0-9][a-z0-9_-]{0,30}$/i.test(name) || name === 'default' || name === 'auto') {
    throw new Error('account name must be alphanumeric/dash and not "default"/"auto"');
  }
  const dir = join(ACCOUNTS_ROOT, name);
  mkdirSync(dir, { recursive: true });
  return { name, command: loginCommand(dir) };
}

export function deleteAccount(name: string): void {
  const dir = accountConfigDir(name);
  if (!dir) throw new Error('unknown account');
  rmSync(dir, { recursive: true, force: true });
}

function loginCommand(dir: string): string {
  return `CLAUDE_CONFIG_DIR="${dir}" claude setup-token`;
}

/** Best-effort: open a terminal window running the interactive login for this
 *  account. Returns false if no known terminal emulator is installed. */
export function openLoginTerminal(name: string): boolean {
  const dir = accountConfigDir(name);
  if (!dir) return false;
  const script = `${loginCommand(dir)}; echo; echo "You can close this window."; sleep 15`;
  const candidates: [string, string[]][] = [
    ['kitty', ['--title', `Slipway login: ${name}`, 'sh', '-c', script]],
    ['alacritty', ['-T', `Slipway login: ${name}`, '-e', 'sh', '-c', script]],
    ['foot', ['-T', `Slipway login: ${name}`, 'sh', '-c', script]],
    ['konsole', ['-e', 'sh', '-c', script]],
    ['xterm', ['-T', `Slipway login: ${name}`, '-e', 'sh', '-c', script]],
  ];
  for (const [bin, args] of candidates) {
    try {
      const child = spawn(bin, args, { stdio: 'ignore', detached: true });
      child.unref();
      if (child.pid) return true;
    } catch {
      // try the next terminal
    }
  }
  return false;
}

/** For "auto" cards: the logged-in account with the most 5h headroom. */
export async function pickLeastLoaded(): Promise<{ name: string; configDir: string | null }> {
  const accounts = (await listAccounts()).filter((a) => a.loggedIn);
  let best = accounts[0] ?? { name: 'default', configDir: null };
  let bestLoad = Infinity;
  for (const account of accounts) {
    const session = account.usage?.limits.find((l) => l.kind === 'session');
    // No readable usage (API key, endpoint down): assume mid-load so a known
    // emptier account wins but an unknown one still beats a nearly-full one.
    const load = session?.percent ?? 50;
    if (load < bestLoad) {
      bestLoad = load;
      best = account;
    }
  }
  return { name: best.name, configDir: best.configDir };
}
