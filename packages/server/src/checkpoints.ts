import { git } from './git.js';

const GIT_ID = ['-c', 'user.email=slipway@localhost', '-c', 'user.name=Slipway'];

/** Checkpoints are ordinary commits on the card's disposable slipway/<id>
 *  branch: restore is `reset --hard`, and Accept squash-merges them away so
 *  the user's history never sees them. */
export class CheckpointManager {
  /** Commit current worktree state if anything changed. Returns the sha, or null if clean. */
  async snapshot(worktree: string, label: string): Promise<string | null> {
    await git(worktree, ['add', '-A']);
    const pending = (await git(worktree, ['status', '--porcelain'])).trim();
    if (!pending) return null;
    await git(worktree, [...GIT_ID, 'commit', '-m', `checkpoint: ${label.slice(0, 72)}`]);
    return (await git(worktree, ['rev-parse', 'HEAD'])).trim();
  }

  /** Put the worktree back exactly at a checkpoint. */
  async restore(worktree: string, sha: string): Promise<void> {
    await git(worktree, ['reset', '--hard', sha]);
    await git(worktree, ['clean', '-fd']);
  }
}
