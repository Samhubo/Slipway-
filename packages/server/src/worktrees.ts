import { join, dirname } from 'node:path';
import { mkdirSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
import { git } from './git.js';
import type { Card } from './db.js';

const GIT_ID = ['-c', 'user.email=slipway@localhost', '-c', 'user.name=Slipway'];

/** The base branch gained commits that textually conflict with the card's
 *  branch — happens when parallel cards touch the same files. */
export class MergeConflictError extends Error {
  constructor(
    public base: string,
    public files: string[]
  ) {
    super(
      `This card's changes conflict with newer commits on '${base}'` +
        (files.length ? ` in: ${files.join(', ')}` : '')
    );
  }
}

/** Instruction for the card's own agent to bring its branch up to date. The
 *  -c identity flags matter: the machine may have no global git identity. */
export function conflictResolvePrompt(err: MergeConflictError): string {
  const id = GIT_ID.join(' ');
  return [
    `Your changes could not be merged: the base branch '${err.base}' has newer commits that conflict with yours` +
      (err.files.length ? ` (conflicting files: ${err.files.join(', ')})` : '') +
      '.',
    '',
    `In your working directory, run \`git ${id} merge --no-edit ${err.base}\`, then resolve every conflict marker so that BOTH your changes and the newer ${err.base} changes keep working together. Finish with \`git add -A && git ${id} commit --no-edit\` to complete the merge, verify the project still builds/runs, then stop.`,
    'Do not change anything unrelated to the conflicts.',
  ].join('\n');
}

/** One git worktree + branch per card so agents run isolated and in parallel. */
export class WorktreeManager {
  constructor(private projectDir: string) {}

  /** Keep .slipway/ out of git status without touching the user's .gitignore. */
  ensureExcluded() {
    const exclude = join(this.projectDir, '.git', 'info', 'exclude');
    if (!existsSync(dirname(exclude))) return;
    const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    if (!current.includes('.slipway/')) appendFileSync(exclude, '\n.slipway/\n');
  }

  async create(cardId: string): Promise<{ worktree: string; branch: string; baseBranch: string }> {
    const baseBranch = (await git(this.projectDir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    const branch = `slipway/${cardId}`;
    const worktree = join(this.projectDir, '.slipway', 'worktrees', cardId);
    mkdirSync(dirname(worktree), { recursive: true });
    await git(this.projectDir, ['worktree', 'add', '-B', branch, worktree, 'HEAD']);
    return { worktree, branch, baseBranch };
  }

  /** Commit whatever the agent left in the worktree, squash-merge it into the
   *  base branch, then clean up. Throws (after aborting the merge) on conflict. */
  async accept(card: Card): Promise<void> {
    if (!card.worktree || !card.branch) throw new Error('card has no worktree');
    await git(card.worktree, ['add', '-A']);
    const pending = (await git(card.worktree, ['status', '--porcelain'])).trim();
    if (pending) {
      await git(card.worktree, [...GIT_ID, 'commit', '-m', `slipway: ${card.title}`]);
    }
    const dirty = (await git(this.projectDir, ['status', '--porcelain'])).trim();
    if (dirty) throw new Error('Project working tree has uncommitted changes; commit or stash them before accepting');
    // Parallel cards branch from the same commit, so the base may have moved
    // since this card started. Sync the card's branch first: a clean merge
    // here guarantees the squash below applies; a conflict is thrown as a
    // MergeConflictError so the caller can hand it back to the agent.
    const base = card.base_branch ?? 'main';
    try {
      await git(card.worktree, [...GIT_ID, 'merge', '--no-edit', base]);
    } catch {
      const files = (await git(card.worktree, ['diff', '--name-only', '--diff-filter=U']))
        .split('\n')
        .map((f) => f.trim())
        .filter(Boolean);
      await git(card.worktree, ['merge', '--abort']).catch(() => {});
      throw new MergeConflictError(base, files);
    }
    try {
      await git(this.projectDir, [...GIT_ID, 'merge', '--squash', card.branch]);
      const staged = (await git(this.projectDir, ['diff', '--cached', '--name-only'])).trim();
      if (staged) {
        await git(this.projectDir, [...GIT_ID, 'commit', '-m', `${card.title} (slipway ${card.id})`]);
      }
    } catch (err) {
      await git(this.projectDir, ['reset', '--merge']).catch(() => {});
      throw new Error(`Merge failed (likely a conflict with newer changes on ${card.base_branch}): ${err instanceof Error ? err.message : err}`);
    }
    await this.remove(card);
  }

  async remove(card: Card): Promise<void> {
    if (card.worktree) {
      await git(this.projectDir, ['worktree', 'remove', '--force', card.worktree]).catch(() => {});
    }
    if (card.branch) {
      await git(this.projectDir, ['branch', '-D', card.branch]).catch(() => {});
    }
  }
}
