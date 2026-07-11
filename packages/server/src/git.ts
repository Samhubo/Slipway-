import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    await git(cwd, ['rev-parse', '--git-dir']);
    return true;
  } catch {
    return false;
  }
}

/** Diff of everything a card changed: committed checkpoints plus any
 *  uncommitted and untracked files, measured against the base branch. */
export async function branchDiff(cwd: string, baseBranch: string): Promise<string> {
  let diff = await git(cwd, ['diff', baseBranch]);
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean);
  for (const file of untracked) {
    diff += await git(cwd, ['diff', '--no-index', '--', '/dev/null', file]).catch(
      (err: { stdout?: string }) => err.stdout ?? ''
    );
  }
  return diff;
}

/** Unified diff of all pending changes (staged, unstaged, and untracked files). */
export async function workingTreeDiff(cwd: string): Promise<string> {
  if (!(await isGitRepo(cwd))) return '';
  let diff = await git(cwd, ['diff', 'HEAD']).catch(() => git(cwd, ['diff']));
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean);
  for (const file of untracked) {
    diff += await git(cwd, ['diff', '--no-index', '--', '/dev/null', file]).catch(
      // git diff --no-index exits 1 when files differ; the diff is still on stdout
      (err: { stdout?: string }) => err.stdout ?? ''
    );
  }
  return diff;
}
