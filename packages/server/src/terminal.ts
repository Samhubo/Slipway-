import { spawn } from 'node:child_process';

/** Open a command in a real terminal window, trying the common Linux emulators
 *  in turn. Returns false if none is installed (caller should then show the
 *  command for the user to run manually). */
export function openTerminal(title: string, script: string, cwd?: string): boolean {
  const full = cwd ? `cd ${JSON.stringify(cwd)} && ${script}` : script;
  const candidates: [string, string[]][] = [
    ['kitty', ['--title', title, 'sh', '-c', full]],
    ['alacritty', ['-T', title, '-e', 'sh', '-c', full]],
    ['foot', ['-T', title, 'sh', '-c', full]],
    ['gnome-terminal', ['--title', title, '--', 'sh', '-c', full]],
    ['konsole', ['-p', `tabtitle=${title}`, '-e', 'sh', '-c', full]],
    ['xterm', ['-T', title, '-e', 'sh', '-c', full]],
  ];
  for (const [bin, args] of candidates) {
    try {
      const child = spawn(bin, args, { stdio: 'ignore', detached: true });
      // ENOENT for a missing emulator arrives as an async 'error' event; swallow
      // it so an unhandled rejection can't crash the server, then try the next.
      child.on('error', () => {});
      child.unref();
      if (child.pid) return true;
    } catch {
      // try the next terminal
    }
  }
  return false;
}
