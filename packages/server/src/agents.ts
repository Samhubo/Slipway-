import { query, type PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { Db, Card } from './db.js';
import type { Hub } from './hub.js';
import { workingTreeDiff } from './git.js';

/** Runs one Claude Agent SDK session per card, streaming every SDK message
 *  into the event log and out to connected UIs. */
export class SessionManager {
  private running = new Map<string, AbortController>();

  constructor(
    private db: Db,
    private hub: Hub,
    private projectDir: string
  ) {}

  isRunning(cardId: string) {
    return this.running.has(cardId);
  }

  stop(cardId: string) {
    this.running.get(cardId)?.abort();
  }

  async start(card: Card): Promise<void> {
    if (this.running.has(card.id)) throw new Error(`card ${card.id} is already running`);
    const abort = new AbortController();
    this.running.set(card.id, abort);
    this.updateCard(card.id, { status: 'running' });

    const emit = (type: string, payload: unknown) => {
      const row = this.db.addEvent(card.id, type, payload);
      this.hub.broadcast('event', row);
    };

    try {
      const session = query({
        prompt: card.prompt,
        options: {
          cwd: this.projectDir,
          permissionMode: card.permission_mode as PermissionMode,
          settingSources: ['user', 'project'],
          abortController: abort,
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
        if (message.type === 'result') {
          costUsd = 'total_cost_usd' in message ? message.total_cost_usd : null;
          failed = message.subtype !== 'success';
        }
      }

      const diff = await workingTreeDiff(this.projectDir);
      emit('diff', { diff });
      this.updateCard(card.id, { status: failed ? 'failed' : 'review', cost_usd: costUsd });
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
  }
}
