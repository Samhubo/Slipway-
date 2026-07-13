import { query, type PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { Db, Card } from './db.js';
import { SWARM_PLACEHOLDER } from './db.js';
import type { Hub } from './hub.js';
import { workingTreeDiff, branchDiff, isGitRepo } from './git.js';
import { WorktreeManager, MergeConflictError, conflictResolvePrompt } from './worktrees.js';
import { CheckpointManager } from './checkpoints.js';
import { summarizeDiff, reviewDiff, type ReviewVerdict } from './review.js';
import { loadVerifyConfig, runVerify, reviewerEnabled } from './verify.js';
import { accountConfigDir, pickLeastLoaded } from './accounts.js';
import { memoryDigest, writeMemory } from './memory.js';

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

// How many roster members of a single swarm may run at once. Ordinary
// autopilot chains stay sequential; only swarms fan out.
const SWARM_CONCURRENCY = 4;

// Planner cards read + decompose but never modify or merge: the Spec Coach
// (sequential chain) and the Swarm Coordinator (parallel roster).
function isPlanner(card: Card): boolean {
  return card.kind === 'spec' || card.kind === 'swarm';
}

const SWARM_ROLES = new Set(['builder', 'scout', 'reviewer']);
/** Coerce a coordinator-supplied role to a known one; default to builder. */
function normalizeRole(role: string | undefined): string {
  const r = role?.trim().toLowerCase();
  return r && SWARM_ROLES.has(r) ? r : 'builder';
}

/** Runs one Claude Agent SDK session per card, streaming every SDK message
 *  into the event log and out to connected UIs. Cards in a git repo get an
 *  isolated worktree so any number can run in parallel. After each session the
 *  Vibe Check pipeline (if configured) verifies the result and feeds failures
 *  back to the agent for a bounded number of retries. */
export class SessionManager {
  private running = new Map<string, AbortController>();
  // Directives sent to a card while it is running: applied at the next turn
  // boundary (once the card parks in review/failed), never mid-merge.
  private steerQueue = new Map<string, string>();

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

  /** Send a directive to a card. If it is idle (parked in review/failed) the
   *  directive resumes its session immediately; if it is running the directive
   *  is queued and applied when the card next parks (never mid-merge). Returns
   *  how the directive was handled. */
  steer(cardId: string, text: string): 'resumed' | 'queued' | 'skipped' {
    const card = this.db.getCard(cardId);
    if (!card) return 'skipped';
    if (this.running.has(cardId)) {
      this.steerQueue.set(cardId, text);
      return 'queued';
    }
    if (card.status === 'review' || card.status === 'failed') {
      void this.start(card, text);
      return 'resumed';
    }
    return 'skipped';
  }

  /** promptOverride is used by Send Back: the reviewer's comment continues the
   *  card's previous session (via resume) inside the same worktree. */
  async start(card: Card, promptOverride?: string): Promise<void> {
    if (this.running.has(card.id)) throw new Error(`card ${card.id} is already running`);
    const abort = new AbortController();
    this.running.set(card.id, abort);
    let retryPrompt: string | null = null;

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

      // Planner cards (spec / swarm coordinator) only talk and read — no verify
      // pipeline, no summary, no merge.
      const verifyConfig = isPlanner(card) ? null : loadVerifyConfig(this.projectDir);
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

      // Reviewer gate: always for autopilot cards, opt-in (config.reviewer)
      // for manual ones. No verdict (reviewer errored) = park for a human.
      let verdict: ReviewVerdict | null = null;
      const wantReviewer =
        !sessionFailed &&
        !abort.signal.aborted &&
        verified &&
        diff.trim() !== '' &&
        !isPlanner(card) &&
        (card.auto === 1 || reviewerEnabled(this.projectDir));
      if (wantReviewer) {
        emit('review_start', {});
        verdict = await reviewDiff(card.worktree ?? cwd, card.title, card.prompt, diff);
        if (verdict) emit('agent_review', verdict);
      }

      // Planner cards produce conversation + delegated cards, never a merge — an
      // autopilot planner closes itself once it has actually delivered its work
      // (not while it is still waiting for answers). For a swarm that means the
      // crew has been assigned real tasks (its members no longer hold the
      // placeholder); for a spec, that any child cards were created.
      const plannerDelivered =
        card.kind === 'swarm'
          ? this.db.childrenOf(card.id).some((c) => c.prompt !== SWARM_PLACEHOLDER)
          : card.kind === 'spec' && this.db.countChildren(card.id) > 0;
      const restingStatus = sessionFailed ? 'failed' : card.auto === 1 && plannerDelivered ? 'done' : 'review';
      this.updateCard(card.id, { status: restingStatus, finished_at: Date.now() });

      if (!sessionFailed && diff.trim() && !isPlanner(card)) {
        const title = verified ? card.title : `${card.title} (verification still failing)`;
        void summarizeDiff(this.projectDir, title, diff).then((summary) => {
          if (summary) this.updateCard(card.id, { summary });
        });
      }

      if (card.auto === 1 && !sessionFailed && !abort.signal.aborted) {
        retryPrompt = await this.autopilotStep(this.db.getCard(card.id)!, verified, verdict, emit);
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

    // A directive that arrived mid-run is applied now the card has parked —
    // but only if it parked for attention (review/failed), never after a clean
    // auto-merge, so steering can't disturb completed work.
    const steer = this.steerQueue.get(card.id);
    if (steer) {
      this.steerQueue.delete(card.id);
      const fresh = this.db.getCard(card.id);
      if (fresh && (fresh.status === 'review' || fresh.status === 'failed')) {
        await this.start(fresh, steer);
        return;
      }
    }

    // A rejected autopilot card retries once with the reviewer's notes; this
    // must happen after the finally above releases the running lock.
    if (retryPrompt) {
      const fresh = this.db.getCard(card.id);
      if (fresh) await this.start(fresh, retryPrompt);
      return;
    }

    // Swarm advancement: whenever a roster member fully settles (merged, parked
    // in review, or failed) the scheduler re-evaluates — refilling freed slots
    // and, once a wave is done, starting the next one (e.g. the reviewer). Also
    // covers a member that parked in Review without an auto-merge.
    const settled = this.db.getCard(card.id);
    if (settled && !this.running.has(settled.id) && settled.parent_id) {
      const parent = this.db.getCard(settled.parent_id);
      if (parent?.kind === 'swarm') this.dispatchSwarm(parent.id, emit);
    }
  }

  /** Autopilot: approve → merge + dispatch next in chain; reject → request one
   *  retry with the reviewer's notes; anything unclear → leave in Review. */
  private async autopilotStep(
    card: Card,
    verified: boolean,
    verdict: ReviewVerdict | null,
    emit: Emit
  ): Promise<string | null> {
    if (isPlanner(card)) {
      // Once work is delivered, kick the roster — swarms fan out in parallel
      // waves, chains run one at a time. Until then (e.g. the planner is still
      // asking questions) leave it be.
      if (card.kind === 'swarm') {
        this.dispatchSwarm(card.id, emit); // no-op while members still hold the placeholder
      } else if (this.db.countChildren(card.id) > 0) {
        this.dispatchNext(card.id, emit);
      }
      return null;
    }
    if (!verified) return null; // vibe check exhausted its own retries: human's turn
    if (verdict && !verdict.approve) {
      if (card.auto_retries < 1) {
        this.updateCard(card.id, { auto_retries: card.auto_retries + 1 });
        return `An automated code reviewer rejected your changes. Address this feedback, then stop:\n\n${verdict.notes}`;
      }
      return null; // rejected twice: park in Review
    }
    if (!verdict) return null; // reviewer unavailable: park in Review
    try {
      await this.worktrees.accept(this.db.getCard(card.id)!);
      this.updateCard(card.id, { status: 'done', worktree: null, branch: null });
      emit('auto_accept', { ok: true });
    } catch (err) {
      // Conflict with newer base commits: let the card's agent resolve it
      // (bounded by the same retry budget as reviewer rejections).
      if (err instanceof MergeConflictError && card.auto_retries < 2) {
        this.updateCard(card.id, { auto_retries: card.auto_retries + 1 });
        emit('conflict', { base: err.base, files: err.files });
        return conflictResolvePrompt(err);
      }
      emit('error', { message: `Autopilot could not merge: ${err instanceof Error ? err.message : err}` });
      return null; // stays in Review with its diff intact
    }
    // Roster members of a swarm are advanced by the parallel scheduler (see the
    // start() finalizer); only sequential chains step forward from here.
    if (card.parent_id) {
      const parent = this.db.getCard(card.parent_id);
      if (parent && parent.kind !== 'swarm') this.dispatchNext(card.parent_id, emit);
    }
    return null;
  }

  private dispatchNext(parentId: string, emit: Emit) {
    const next = this.db.nextChild(parentId);
    if (next) {
      emit('chain_next', { id: next.id, title: next.title });
      void this.start(next);
    } else {
      emit('chain_done', {});
    }
  }

  /** Parallel roster scheduler. Launches every un-dispatched card of the swarm's
   *  lowest active wave, up to SWARM_CONCURRENCY in flight at once. Re-invoked
   *  each time a member settles, so freed slots refill and — once a wave is fully
   *  settled — the next wave (e.g. the reviewer) begins. Idempotent: it never
   *  re-dispatches a card that is already running. */
  private dispatchSwarm(parentId: string, emit: Emit) {
    // Only members the coordinator has actually assigned are "real" work; a
    // member still holding the placeholder is waiting and is never dispatched.
    const real = this.db.childrenOf(parentId).filter((k) => k.prompt !== SWARM_PLACEHOLDER);
    if (real.length === 0) return; // crew not assigned yet — nothing to do
    const active = real.filter((k) => k.status === 'backlog' || k.status === 'running');
    if (active.length === 0) {
      emit('swarm_done', {});
      return;
    }
    const wave = Math.min(...active.map((k) => k.chain_order ?? 0));
    const inFlight = real.filter((k) => this.running.has(k.id)).length;
    let slots = SWARM_CONCURRENCY - inFlight;
    const pending = active.filter(
      (k) => (k.chain_order ?? 0) === wave && k.status === 'backlog' && !this.running.has(k.id)
    );
    for (const child of pending) {
      if (slots <= 0) break;
      slots--;
      emit('swarm_dispatch', { id: child.id, title: child.title, role: child.role, wave });
      void this.start(child);
    }
  }

  /** Assign the coordinator's tasks onto the crew already on the board, matched
   *  by role and in order. Extra tasks become new members; crew the coordinator
   *  left unassigned are removed. Returns the titles it settled. */
  private assignSwarmTasks(
    card: Card,
    specs: { title?: string; prompt?: string; role?: string }[]
  ): string[] {
    const pool: Record<string, Card[]> = {};
    for (const c of this.db.childrenOf(card.id)) {
      if (c.prompt === SWARM_PLACEHOLDER) (pool[c.role ?? 'builder'] ??= []).push(c);
    }
    const titles: string[] = [];
    for (const s of specs) {
      const role = normalizeRole(s.role);
      const prompt = s.prompt!.trim();
      const title = s.title?.trim() || prompt.slice(0, 60);
      const ph = (pool[role] ?? []).shift();
      if (ph) {
        this.updateCard(ph.id, { title, prompt });
      } else {
        const c = this.db.createCard({
          title,
          prompt,
          parentId: card.id,
          role,
          auto: card.auto === 1,
          chainOrder: role === 'reviewer' ? 1 : 0,
          account: card.account,
          model: card.model ?? undefined,
          effort: card.effort ?? undefined,
        });
        this.hub.broadcast('card_update', c);
      }
      titles.push(title);
    }
    // Trim crew the coordinator never gave a task to.
    for (const leftovers of Object.values(pool)) {
      for (const ph of leftovers) {
        this.db.deleteCard(ph.id);
        this.hub.broadcast('card_removed', { id: ph.id });
      }
    }
    return titles;
  }

  /** Spec Coach path: create a sequential chain of new cards in build order. */
  private createChainCards(card: Card, specs: { title?: string; prompt?: string }[]): string[] {
    let order = this.db.countChildren(card.id);
    const titles: string[] = [];
    for (const s of specs) {
      const prompt = s.prompt!.trim();
      const c = this.db.createCard({
        title: s.title?.trim() || prompt.slice(0, 60),
        prompt,
        parentId: card.id,
        auto: card.auto === 1,
        chainOrder: order++,
        account: card.account,
        model: card.model ?? undefined,
        effort: card.effort ?? undefined,
      });
      this.hub.broadcast('card_update', c);
      titles.push(c.title);
    }
    return titles;
  }

  /** One SDK session (or resumed continuation). Returns true if it errored. */
  private async runOnce(card: Card, prompt: string, cwd: string, abort: AbortController, emit: Emit): Promise<boolean> {
    const configDir = accountConfigDir(card.account);
    // The shared memory index rides along in the (cached) system prompt so every
    // agent starts with what earlier work already learned.
    const digest = memoryDigest(this.projectDir);
    const session = query({
      prompt,
      options: {
        cwd,
        ...(configDir
          ? { env: { ...(process.env as Record<string, string>), CLAUDE_CONFIG_DIR: configDir } }
          : {}),
        // The claude_code preset injects environment context (cwd, platform,
        // git status) — without it agents guess absolute paths. The memory
        // digest is appended (and cached) rather than re-sent each turn.
        systemPrompt: { type: 'preset', preset: 'claude_code', append: digest },
        permissionMode: card.permission_mode as PermissionMode,
        ...(card.model ? { model: MODEL_MAP[card.model] ?? card.model } : {}),
        ...(card.effort ? { effort: card.effort as Effort } : {}),
        // Planner cards (Spec Coach / Swarm Coordinator) must not modify
        // anything: read-only tool set.
        ...(isPlanner(card) ? { allowedTools: ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'] } : {}),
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
      // Planners hand off work as a ```slipway-cards``` JSON block. The Spec
      // Coach *creates* a sequential chain of new cards; the Swarm Coordinator
      // *assigns* tasks onto the crew already materialised on the board.
      if (isPlanner(card) && message.type === 'assistant') {
        for (const block of message.message?.content ?? []) {
          if (block.type !== 'text') continue;
          for (const match of block.text.matchAll(/```slipway-cards\s*([\s\S]*?)```/g)) {
            try {
              const specs = (
                JSON.parse(match[1]) as { title?: string; prompt?: string; role?: string; wave?: number }[]
              ).filter((s) => s.prompt?.trim());
              const titles =
                card.kind === 'swarm'
                  ? this.assignSwarmTasks(card, specs)
                  : this.createChainCards(card, specs);
              if (titles.length) emit('spawned_cards', { titles, auto: card.auto === 1, swarm: card.kind === 'swarm' });
            } catch {
              emit('error', { message: 'Planner produced an unparseable slipway-cards block' });
            }
          }
        }
      }
      // Any card may contribute to shared memory via a ```slipway-memory``` block.
      // The server writes it to the project-wide store (outside the worktree) so
      // it is instantly available to every other agent.
      if (message.type === 'assistant') {
        for (const block of message.message?.content ?? []) {
          if (block.type !== 'text') continue;
          for (const match of block.text.matchAll(/```slipway-memory\s*([\s\S]*?)```/g)) {
            try {
              const raw = JSON.parse(match[1]) as
                | { title?: string; category?: string; body?: string }
                | { title?: string; category?: string; body?: string }[];
              for (const entry of Array.isArray(raw) ? raw : [raw]) {
                if (!entry.title?.trim() || !entry.body?.trim()) continue;
                const mem = writeMemory(this.projectDir, {
                  title: entry.title,
                  category: entry.category,
                  body: entry.body,
                });
                this.hub.broadcast('memory_update', { name: mem.name });
                emit('memory_saved', { name: mem.name, title: mem.title, category: mem.category });
              }
            } catch {
              // ignore a malformed memory block — never fail the card over it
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
