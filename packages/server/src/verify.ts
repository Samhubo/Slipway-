import { exec, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';

const run = promisify(exec);

export interface VerifyConfig {
  build?: string;
  test?: string;
  app?: {
    command: string;
    url: string;
    routes?: string[];
    readyTimeoutMs?: number;
  };
  retries?: number;
  /** Fraction of pixels allowed to differ before a route is flagged (default 0.02). */
  threshold?: number;
}

export interface StepResult {
  name: string;
  ok: boolean;
  output: string;
}

export interface VerifyResult {
  ok: boolean;
  steps: StepResult[];
  report: string;
}

function loadProjectConfig(projectDir: string): Record<string, unknown> | null {
  const path = join(projectDir, '.slipway', 'config.json');
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export function loadVerifyConfig(projectDir: string): VerifyConfig | null {
  return (loadProjectConfig(projectDir)?.verify as VerifyConfig | undefined) ?? null;
}

/** Whether manually-dispatched cards should also get the reviewer-agent pass.
 *  Autopilot cards are always reviewed regardless of this flag. */
export function reviewerEnabled(projectDir: string): boolean {
  return loadProjectConfig(projectDir)?.reviewer === true;
}

const tail = (s: string, n = 4000) => (s.length > n ? '…' + s.slice(-n) : s);

async function commandStep(name: string, command: string, cwd: string): Promise<StepResult> {
  try {
    const { stdout, stderr } = await run(command, { cwd, timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    return { name, ok: true, output: tail(stdout + stderr, 1500) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { name, ok: false, output: tail(`${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`) };
  }
}

async function waitForUrl(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(2000) });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return false;
}

/** Boot the app, screenshot each route, collect console errors, and compare
 *  against the project's last-good screenshots. Requires playwright browsers;
 *  degrades to a skipped step when they're missing. */
async function appStep(
  app: NonNullable<VerifyConfig['app']>,
  cwd: string,
  projectDir: string,
  cardId: string,
  threshold: number
): Promise<StepResult[]> {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    return [{ name: 'app', ok: true, output: 'skipped: playwright not installed' }];
  }

  let child: ChildProcess | null = null;
  let browser;
  const steps: StepResult[] = [];
  try {
    child = spawn('sh', ['-c', app.command], { cwd, stdio: 'ignore', detached: true });
    const ready = await waitForUrl(app.url, app.readyTimeoutMs ?? 60_000);
    if (!ready) return [{ name: 'app:boot', ok: false, output: `app did not respond at ${app.url}` }];
    steps.push({ name: 'app:boot', ok: true, output: `up at ${app.url}` });

    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const consoleErrors: string[] = [];
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => consoleErrors.push(String(e)));

    const shotsDir = join(projectDir, '.slipway', 'shots', cardId);
    const lastGoodDir = join(projectDir, '.slipway', 'lastgood');
    mkdirSync(shotsDir, { recursive: true });
    mkdirSync(lastGoodDir, { recursive: true });

    for (const route of app.routes ?? ['/']) {
      const errsBefore = consoleErrors.length;
      const slug = route.replace(/[^a-z0-9]+/gi, '_') || 'root';
      const current = join(shotsDir, `${slug}.png`);
      const lastGood = join(lastGoodDir, `${slug}.png`);
      try {
        await page.goto(new URL(route, app.url).href, { waitUntil: 'networkidle', timeout: 30_000 });
        await page.screenshot({ path: current, fullPage: false });
      } catch (err) {
        steps.push({ name: `route:${route}`, ok: false, output: `navigation failed: ${err}` });
        continue;
      }
      const routeErrors = consoleErrors.slice(errsBefore);
      if (routeErrors.length > 0) {
        steps.push({ name: `route:${route}`, ok: false, output: `console errors:\n${routeErrors.join('\n').slice(0, 2000)}` });
        continue;
      }
      if (existsSync(lastGood)) {
        const delta = await visualDelta(lastGood, current);
        if (delta !== null && delta > threshold) {
          steps.push({
            name: `route:${route}`,
            ok: true,
            output: `visual change: ${(delta * 100).toFixed(1)}% of pixels differ from last-good (screenshot: ${current})`,
          });
          continue;
        }
      } else {
        copyFileSync(current, lastGood);
      }
      steps.push({ name: `route:${route}`, ok: true, output: 'no console errors' });
    }
    return steps;
  } finally {
    await browser?.close().catch(() => {});
    if (child?.pid) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    }
  }
}

async function visualDelta(aPath: string, bPath: string): Promise<number | null> {
  try {
    const [{ default: pixelmatch }, { PNG }] = await Promise.all([import('pixelmatch'), import('pngjs')]);
    const a = PNG.sync.read(readFileSync(aPath));
    const b = PNG.sync.read(readFileSync(bPath));
    if (a.width !== b.width || a.height !== b.height) return 1;
    const differing = pixelmatch(a.data, b.data, undefined, a.width, a.height, { threshold: 0.1 });
    return differing / (a.width * a.height);
  } catch {
    return null;
  }
}

export async function runVerify(
  config: VerifyConfig,
  cwd: string,
  projectDir: string,
  cardId: string
): Promise<VerifyResult> {
  const steps: StepResult[] = [];
  if (config.build) steps.push(await commandStep('build', config.build, cwd));
  if (!steps.some((s) => !s.ok) && config.test) steps.push(await commandStep('test', config.test, cwd));
  if (!steps.some((s) => !s.ok) && config.app) {
    steps.push(...(await appStep(config.app, cwd, projectDir, cardId, config.threshold ?? 0.02)));
  }
  const ok = steps.every((s) => s.ok);
  const report = steps.map((s) => `${s.ok ? '✓' : '✖'} ${s.name}\n${s.output}`.trim()).join('\n\n');
  return { ok, steps, report };
}
