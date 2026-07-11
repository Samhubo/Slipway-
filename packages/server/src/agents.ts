import { query, type PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { Db, Card } from './db.js';
import type { Hub } from './hub.js';
import { workingTreeDiff, isGitRepo } from './git.js';
import { WorktreeManager } from './worktrees.js';

/** Runs one Claude Agent SDK session per card, streaming every SDK message
 *  into the event log and out to connected UIs. Cards in a git repo get an
 *  isolated worktree so any number can run in parallel. */
export class SessionManager {
  private running = new Map<string, AbortController>();

  constructor(
    private db: Db,
    private hub: Hub,
    private projectDir: string,
    private worktrees: WorktreeManager
  ) {}

  isRunning(cardId: string) {
    return this.running.has(cardId);
  }

  stop(cardId: string) {
    this.running.get(cardId)?.abort();
  }

  /** promptOverride is used by Send Back: the reviewer's comment continues the
   *  card's previous session (via resume) inside the same worktree. */
  async start(card: Card, promptOverride?: string): Promise<void> {
    if (this.running.has(card.id)) throw new Error(`card ${card.id} is already running`);
    const abort = new AbortController();
    this.running.set(card.id, abort);

    const emit = (type: string, payload: unknown) => {
      const row = this.db.addEvent(card.id, type, payload);
      this.hub.broadcast('event', row);
    };

    try {
      let cwd = this.projectDir;
      if (await isGitRepo(this.projectDir)) {
        if (!card.worktree) {
          const wt = await this.worktrees.create(card.id);
          card = this.updateCard(card.id, {
            worktree: wt.worktree,
            branch: wt.branch,
            base_branch: wt.baseBranch,
          })!;
          emit('worktree', { worktree: wt.worktree, branch: wt.branch, base: wt.baseBranch });
        }
        cwd = card.worktree!;
      }
      this.updateCard(card.id, { status: 'running' });

      const session = query({
        prompt: promptOverride ?? card.prompt,
        options: {
          cwd,
          permissionMode: card.permission_mode as PermissionMode,
          settingSources: ['user', 'project'],
          abortController: abort,
          ...(card.session_id ? { resume: card.session_id } : {}),
          canUseTool: async (toolName, input) => {
            emit('permission_wait', { toolName });
            const decision = await this.hub.requestPermission(card.id, toolName, input);
            if (decision.behavior === 'allow') return { behavior: 'allow', updatedInput: input };
            return { behavior: 'deny', message: decision.message ?? 'Denied by user in Slipway UI' };
          },
        },
      });

      let costUsd: number | null = null;
      let failed = false;
      for await (const message of session) {
        emit('sdk', message);
        if (message.type === 'system' && message.subtype === 'init') {
          this.updateCard(card.id, { session_id: message.session_id });
        }
        if (message.type === 'result') {
          costUsd = 'total_cost_usd' in message ? message.total_cost_usd : null;
          failed = message.subtype !== 'success';
        }
      }

      const diff = await workingTreeDiff(cwd);
      emit('diff', { diff });
      this.updateCard(card.id, {
        status: failed ? 'failed' : 'review',
        cost_usd: (this.db.getCard(card.id)?.cost_usd ?? 0) + (costUsd ?? 0),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emit('error', { message });
      this.updateCard(card.id, { status: abort.signal.aborted ? 'backlog' : 'failed' });
    } finally {
      this.running.delete(card.id);
    }
  }

  private updateCard(id: string, fields: Partial<Card>) {
    const updated = this.db.updateCard(id, fields);
    if (updated) this.hub.broadcast('card_update', updated);
    return updated;
  }
}
