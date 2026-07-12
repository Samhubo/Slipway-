import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RunInfo {
  /** Shell command that starts the program, or null if we couldn't detect one. */
  command: string | null;
  /** Directory the command should run in (the project root). */
  cwd: string;
  /** How we figured it out / what to do — always human-readable. */
  note: string;
}

const read = (p: string) => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

/** Inspect a project and work out how to start the program built in it. Covers
 *  the common cases (Node scripts, Python, Rust, Go, Make, static HTML) and
 *  honours an explicit `run` override in .slipway/config.json. */
export function detectRunInfo(projectDir: string): RunInfo {
  const has = (f: string) => existsSync(join(projectDir, f));

  // 1. Explicit override: .slipway/config.json { "run": "..." } wins over guessing.
  const cfgRaw = read(join(projectDir, '.slipway', 'config.json'));
  if (cfgRaw) {
    try {
      const cfg = JSON.parse(cfgRaw);
      const run = typeof cfg.run === 'string' ? cfg.run : cfg.run?.command;
      if (typeof run === 'string' && run.trim()) {
        return { command: run.trim(), cwd: projectDir, note: 'From .slipway/config.json' };
      }
    } catch {
      // fall through to auto-detection
    }
  }

  // 2. Node: pick the package manager from the lockfile, then a start script.
  const pkgRaw = read(join(projectDir, 'package.json'));
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw);
      const scripts: Record<string, string> = pkg.scripts ?? {};
      const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') ? 'bun' : 'npm';
      const runScript = (name: string) =>
        pm === 'npm' ? `npm run ${name}` : `${pm} ${name}`;
      if (scripts.start) return { command: pm === 'npm' ? 'npm start' : `${pm} start`, cwd: projectDir, note: `package.json "start" script (${pm})` };
      if (scripts.dev) return { command: runScript('dev'), cwd: projectDir, note: `package.json "dev" script (${pm})` };
      if (scripts.serve) return { command: runScript('serve'), cwd: projectDir, note: `package.json "serve" script (${pm})` };
      if (pkg.bin) {
        const binName = typeof pkg.bin === 'string' ? pkg.name : Object.keys(pkg.bin)[0];
        return { command: `${pm === 'npm' ? 'npx' : pm} ${binName}`, cwd: projectDir, note: `CLI defined in package.json "bin"` };
      }
      if (pkg.main) return { command: `node ${pkg.main}`, cwd: projectDir, note: 'package.json "main" entry' };
    } catch {
      // fall through
    }
  }

  // 3. Python.
  if (has('manage.py')) return { command: 'python manage.py runserver', cwd: projectDir, note: 'Django project' };
  for (const entry of ['main.py', 'app.py', 'run.py', '__main__.py']) {
    if (has(entry)) return { command: `python ${entry}`, cwd: projectDir, note: `Python entry point ${entry}` };
  }
  if (has('pyproject.toml')) return { command: 'python -m ' + (projectDir.split('/').pop() ?? 'app'), cwd: projectDir, note: 'Python package (pyproject.toml)' };

  // 4. Rust / Go / Make / static site.
  if (has('Cargo.toml')) return { command: 'cargo run', cwd: projectDir, note: 'Rust crate (Cargo.toml)' };
  if (has('go.mod')) return { command: 'go run .', cwd: projectDir, note: 'Go module (go.mod)' };
  if (has('Makefile')) {
    const mk = read(join(projectDir, 'Makefile')) ?? '';
    if (/^run:/m.test(mk)) return { command: 'make run', cwd: projectDir, note: 'Makefile "run" target' };
  }
  if (has('index.html')) return { command: `xdg-open ${join(projectDir, 'index.html')}`, cwd: projectDir, note: 'Static site — opens index.html in your browser' };

  return {
    command: null,
    cwd: projectDir,
    note: 'Could not detect a start command. Add one to .slipway/config.json as {"run": "<command>"}.',
  };
}
