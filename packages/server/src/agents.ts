import { query, type PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { Db, Card } from './db.js';
import type { Hub } from './hub.js';
import { workingTreeDiff, branchDiff, isGitRepo } from './git.js';
import { WorktreeManager } from './worktrees.js';
import { CheckpointManager } from './checkpoints.js';
import { summarizeDiff } from './review.js';
import { loadVerifyConfig, runVerify } from './verify.js';
import { accountConfigDir, pickLeastLoaded } from './accounts.js';

type Emit = (type: string, payload: unknown) => void;

// Friendly names from the UI → what the SDK/CLI accepts. Aliases like
// 'sonnet' resolve to the latest model of that family.
const MODEL_MAP: Record<string, string> = {
  fable: 'claude-fable-5',
  opus: 'opus',
  sonnet: 'sonnet',
  haiku: 'haiku',
};

type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Runs one Claude Agent SDK session per card, streaming every SDK message
 *  into the event log and out to connected UIs. Cards in a git repo get an
 *  isolated worktree so any number can run in parallel. After each session the
 *  Vibe Check pipeline (if configured) verifies the result and feeds failures
 *  back to the agent for a bounded number of retries. */
export class SessionManager {
  private running = new Map<string, AbortController>();

  constructor(
    private db: Db,
    private hub: Hub,
    private projectDir: string,
    private worktrees: WorktreeManager,
    private checkpoints: CheckpointManager = new CheckpointManager()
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

    const emit: Emit = (type, payload) => {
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
      // Resolve 'auto' to the logged-in account with the most 5h headroom, then
      // pin the choice so resumed sessions stay on the account that owns them.
      if (!card.account || card.account === 'auto') {
        const picked = await pickLeastLoaded();
        card = this.updateCard(card.id, { account: picked.name })!;
        emit('account', { account: picked.name });
      }
      this.updateCard(card.id, { status: 'running', started_at: Date.now(), finished_at: null });

      // Spec cards only talk and read — no verify pipeline, no summary.
      const verifyConfig = card.kind === 'spec' ? null : loadVerifyConfig(this.projectDir);
      const maxRetries = verifyConfig?.retries ?? 2;
      let prompt = promptOverride ?? card.prompt;
      let sessionFailed = false;
      let verified = true;

      for (let attempt = 0; ; attempt++) {
        card = this.db.getCard(card.id)!;
        sessionFailed = await this.runOnce(card, prompt, cwd, abort, emit);
        if (sessionFailed || abort.signal.aborted || !verifyConfig) break;

        emit('verify_start', { attempt });
        const result = await runVerify(verifyConfig, cwd, this.projectDir, card.id);
        emit('verify', { ok: result.ok, report: result.report, attempt });
        verified = result.ok;
        if (result.ok || attempt >= maxRetries) break;
        prompt = `Automatic verification of your changes failed. Fix the issues below, then stop.\n\n${result.report}`;
      }

      if (card.worktree) {
        const sha = await this.checkpoints.snapshot(card.worktree, `${card.title} · final`).catch(() => null);
        if (sha) emit('checkpoint', { sha, label: 'final' });
      }
      const diff = card.worktree
        ? await branchDiff(card.worktree, card.base_branch!)
        : await workingTreeDiff(cwd);
      emit('diff', { diff });
      this.updateCard(card.id, { status: sessionFailed ? 'failed' : 'review', finished_at: Date.now() });

      if (!sessionFailed && diff.trim() && card.kind !== 'spec') {
        const title = verified ? card.title : `${card.title} (verification still failing)`;
        void summarizeDiff(this.projectDir, title, diff).then((summary) => {
          if (summary) this.updateCard(card.id, { summary });
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emit('error', { message });
      this.updateCard(card.id, {
        status: abort.signal.aborted ? 'backlog' : 'failed',
        finished_at: Date.now(),
      });
    } finally {
      this.running.delete(card.id);
    }
  }

  /** One SDK session (or resumed continuation). Returns true if it errored. */
  private async runOnce(card: Card, prompt: string, cwd: string, abort: AbortController, emit: Emit): Promise<boolean> {
    const configDir = accountConfigDir(card.account);
    const session = query({
      prompt,
      options: {
        cwd,
        ...(configDir
          ? { env: { ...(process.env as Record<string, string>), CLAUDE_CONFIG_DIR: configDir } }
          : {}),
        // The claude_code preset injects environment context (cwd, platform,
        // git status) — without it agents guess absolute paths.
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        permissionMode: card.permission_mode as PermissionMode,
        ...(card.model ? { model: MODEL_MAP[card.model] ?? card.model } : {}),
        ...(card.effort ? { effort: card.effort as Effort } : {}),
        // Spec Coach must not modify anything: read-only tool set.
        ...(card.kind === 'spec' ? { allowedTools: ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'] } : {}),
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

    let failed = false;
    let turn = 0;
    for await (const message of session) {
      emit('sdk', message);
      if (message.type === 'system' && message.subtype === 'init') {
        this.updateCard(card.id, { session_id: message.session_id });
      }
      // Spec Coach hands off implementation work as a ```slipway-cards``` JSON
      // block — turn each entry into a real backlog card.
      if (card.kind === 'spec' && message.type === 'assistant') {
        for (const block of message.message?.content ?? []) {
          if (block.type !== 'text') continue;
          for (const match of block.text.matchAll(/```slipway-cards\s*([\s\S]*?)```/g)) {
            try {
              const specs = JSON.parse(match[1]) as { title?: string; prompt?: string }[];
              const created = specs
                .filter((s) => s.prompt?.trim())
                .map((s) => {
                  const c = this.db.createCard({
                    title: s.title?.trim() || s.prompt!.trim().slice(0, 60),
                    prompt: s.prompt!.trim(),
                  });
                  this.hub.broadcast('card_update', c);
                  return c.title;
                });
              if (created.length) emit('spawned_cards', { titles: created });
            } catch {
              emit('error', { message: 'Spec Coach produced an unparseable slipway-cards block' });
            }
          }
        }
      }
      // After each tool-result round-trip the agent's changes are on disk:
      // snapshot them so the Timeline can restore to this exact moment.
      if (message.type === 'user' && card.worktree) {
        turn += 1;
        const sha = await this.checkpoints.snapshot(card.worktree, `${card.title} · turn ${turn}`).catch(() => null);
        if (sha) emit('checkpoint', { sha, label: `turn ${turn}` });
      }
      if (message.type === 'result') {
        failed = message.subtype !== 'success';
        const cost = 'total_cost_usd' in message ? message.total_cost_usd : null;
        if (cost != null) {
          this.updateCard(card.id, { cost_usd: (this.db.getCard(card.id)?.cost_usd ?? 0) + cost });
        }
      }
    }
    return failed;
  }

  private updateCard(id: string, fields: Partial<Card>) {
    const updated = this.db.updateCard(id, fields);
    if (updated) this.hub.broadcast('card_update', updated);
    return updated;
  }
}
