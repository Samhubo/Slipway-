import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { Db, SWARM_PLACEHOLDER } from './db.js';
import { Hub } from './hub.js';
import { SessionManager } from './agents.js';
import { WorktreeManager, MergeConflictError, conflictResolvePrompt } from './worktrees.js';
import { workingTreeDiff, branchDiff, isGitRepo, git } from './git.js';
import { CheckpointManager } from './checkpoints.js';
import { startPreviewProxy } from './preview.js';
import { getUsage } from './usage.js';
import { getModels } from './models.js';
import { listAccounts, createAccount, deleteAccount, openLoginTerminal } from './accounts.js';
import { detectRunInfo } from './runinfo.js';
import { openTerminal } from './terminal.js';
import { detectTools, startPty } from './pty.js';
import type { IPty } from 'node-pty';
import { getMemory, writeMemory, deleteMemory, memoryGraph } from './memory.js';
import { readFileSync, existsSync as fsExistsSync } from 'node:fs';

export interface ServerOptions {
  projectDir: string;
  port?: number;
  host?: string;
}

function specCoachPrompt(idea: string): string {
  return `You are Slipway's Spec Coach. The user wants to build:

"${idea}"

You may read the project to understand its current state, but you must NOT write, edit, or create any files, and you must NOT implement anything.

Step 1 (this turn): Ask the 3-5 most important clarifying questions — the ones whose answers most change what gets built. Number them and suggest 2-3 concrete options each. Then stop and wait for the user's reply.

Step 2 (after the user answers): Reply with
(a) a short spec: what will be built, key decisions, what is explicitly out of scope;
(b) a fenced code block tagged exactly \`slipway-cards\` containing a JSON array of 3-8 small implementation cards in build order, e.g.:

\`\`\`slipway-cards
[{"title": "Scaffold Vite app", "prompt": "Scaffold a Vite + vanilla TS app with ..."}]
\`\`\`

Each card prompt must be fully self-contained (repeat the relevant spec decisions inside it — the implementing agent will not see this conversation). If the user's answers raise a critical new question, ask it instead and wait again.`;
}

interface RosterShape {
  builders: number;
  scouts: number;
  reviewer: boolean;
}

/** The Swarm Coordinator: reads the repo, then assigns a focused task to each
 *  member of a crew that has ALREADY been assembled on the board. It delegates,
 *  never edits, and does not stop to ask questions — a swarm launches straight
 *  into parallel work. */
function swarmCoordinatorPrompt(mission: string, roster: RosterShape): string {
  const crew: string[] = [];
  for (let i = 1; i <= roster.builders; i++) crew.push(`Builder ${i} (role: builder)`);
  for (let i = 1; i <= roster.scouts; i++) crew.push(`Scout ${i} (role: scout, read-only recon)`);
  if (roster.reviewer) crew.push('Reviewer (role: reviewer, inspects the finished work)');
  return `You are Slipway's Swarm Coordinator. The mission is:

"${mission}"

Your crew is already assembled and waiting on the board:
${crew.map((c) => `- ${c}`).join('\n')}

You may read the project to understand it, but you must NOT write, edit, or create any files yourself — you assign and delegate. Read what you need, then reply with a short plan followed by a fenced code block tagged exactly \`slipway-cards\` containing a JSON array with EXACTLY ONE object per crew member, in the same order as listed above:

\`\`\`slipway-cards
[
  {"role": "builder", "title": "Checkout API", "prompt": "Implement ..."},
  {"role": "scout",   "title": "Map the integration points", "prompt": "Investigate and report ... (read-only)"},
  {"role": "reviewer","title": "Review the changes", "prompt": "Review the merged work for ..."}
]
\`\`\`

Rules:
- Give exactly one entry per crew member above, matching its role. Do not add or drop members.
- Builders and scouts work in parallel, so give each an independent, non-overlapping slice — avoid two builders editing the same files.
- Each prompt must be fully self-contained: repeat the relevant mission context, because the crew member will not see this conversation. The reviewer inspects the completed work.`;
}

function webDistDir(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require.resolve('@slipway/web/package.json');
    const dist = join(dirname(pkg), 'dist');
    return existsSync(dist) ? dist : null;
  } catch {
    return null;
  }
}

export async function startServer(
  opts: ServerOptions
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const { projectDir, port = 4177, host = '127.0.0.1' } = opts;
  const db = new Db(projectDir);
  const hub = new Hub();
  const worktrees = new WorktreeManager(projectDir);
  // Worktrees, the timeline, and Accept all need git — initialize new project
  // folders automatically with a sane .gitignore and a snapshot commit.
  if (!(await isGitRepo(projectDir))) {
    const gitignore = join(projectDir, '.gitignore');
    if (!existsSync(gitignore)) {
      writeFileSync(gitignore, 'node_modules/\ndist/\nbuild/\n.slipway/\n*.log\n.env\n.DS_Store\n');
    }
    const identity = ['-c', 'user.email=slipway@localhost', '-c', 'user.name=Slipway'];
    await git(projectDir, ['init', '-b', 'main']);
    await git(projectDir, ['add', '-A']);
    await git(projectDir, [...identity, 'commit', '--allow-empty', '-m', 'slipway: initial snapshot']);
  }
  worktrees.ensureExcluded();
  const checkpoints = new CheckpointManager();
  const sessions = new SessionManager(db, hub, projectDir, worktrees, checkpoints);

  const app = Fastify({ logger: false });
  await app.register(fastifyWebsocket);

  const dist = webDistDir();
  if (dist) {
    await app.register(fastifyStatic, { root: dist });
  }

  app.get('/ws', { websocket: true }, (socket) => {
    hub.addClient(socket);
    // Terminal-grid panes: each connection owns its own PTYs, keyed by paneId,
    // and they are torn down when the socket closes (a refresh starts fresh).
    const ptys = new Map<string, IPty>();
    const send = (type: string, data: unknown) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type, data }));
    };
    socket.on('message', (raw: Buffer) => {
      let m: { t?: string; paneId?: string; tool?: string; data?: string; cols?: number; rows?: number };
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!m.t || !m.paneId) return;
      const paneId = m.paneId;
      if (m.t === 'pty_start') {
        if (ptys.has(paneId)) return;
        try {
          const p = startPty(m.tool ?? 'shell', projectDir, m.cols ?? 80, m.rows ?? 24);
          ptys.set(paneId, p);
          p.onData((chunk) => send('pty_data', { paneId, chunk }));
          p.onExit(({ exitCode }) => {
            ptys.delete(paneId);
            send('pty_exit', { paneId, code: exitCode });
          });
        } catch (err) {
          send('pty_exit', { paneId, code: -1, error: err instanceof Error ? err.message : String(err) });
        }
      } else if (m.t === 'pty_input') {
        ptys.get(paneId)?.write(m.data ?? '');
      } else if (m.t === 'pty_resize') {
        try {
          ptys.get(paneId)?.resize(m.cols ?? 80, m.rows ?? 24);
        } catch {
          // pane already gone
        }
      } else if (m.t === 'pty_kill') {
        const p = ptys.get(paneId);
        if (p) {
          try {
            p.kill();
          } catch {
            // already dead
          }
          ptys.delete(paneId);
        }
      }
    });
    socket.on('close', () => {
      for (const p of ptys.values()) {
        try {
          p.kill();
        } catch {
          // already dead
        }
      }
      ptys.clear();
    });
  });

  // Which coding CLIs are installed — the terminal grid disables the rest.
  app.get('/api/tools', async () => detectTools());

  // Project memory — a shared knowledge graph agents read and write.
  app.get('/api/memory', async () => memoryGraph(projectDir));

  app.get<{ Params: { name: string } }>('/api/memory/:name', async (req, reply) => {
    const mem = getMemory(projectDir, req.params.name);
    if (!mem) return reply.code(404).send({ error: 'memory not found' });
    return mem;
  });

  app.post<{ Body: { title?: string; category?: string; body?: string; name?: string } }>(
    '/api/memory',
    async (req, reply) => {
      const { title, category, body, name } = req.body ?? {};
      if (!title?.trim() || !body?.trim()) return reply.code(400).send({ error: 'title and body are required' });
      const mem = writeMemory(projectDir, { title, category, body, name });
      hub.broadcast('memory_update', { name: mem.name });
      return mem;
    }
  );

  app.patch<{ Params: { name: string }; Body: { title?: string; category?: string; body?: string } }>(
    '/api/memory/:name',
    async (req, reply) => {
      const existing = getMemory(projectDir, req.params.name);
      if (!existing) return reply.code(404).send({ error: 'memory not found' });
      const { title, category, body } = req.body ?? {};
      const mem = writeMemory(projectDir, {
        name: existing.name,
        title: title?.trim() || existing.title,
        category: category || existing.category,
        body: body ?? existing.body,
      });
      hub.broadcast('memory_update', { name: mem.name });
      return mem;
    }
  );

  app.delete<{ Params: { name: string } }>('/api/memory/:name', async (req, reply) => {
    const ok = deleteMemory(projectDir, req.params.name);
    if (!ok) return reply.code(404).send({ error: 'memory not found' });
    hub.broadcast('memory_update', { name: req.params.name, removed: true });
    return { ok: true };
  });

  // Preview proxy (started after listen, once the real port is known): mirrors
  // the project's dev server with the Lens overlay injected. Configured via
  // .slipway/config.json → preview.url (falls back to verify.app.url).
  let previewUrl: string | null = null;
  let closePreview: (() => Promise<void>) | null = null;
  const startPreview = async (actualPort: number) => {
    const configPath = join(projectDir, '.slipway', 'config.json');
    if (!fsExistsSync(configPath)) return;
    try {
      const config = JSON.parse(readFileSync(configPath, 'utf8'));
      const target: string | undefined = config.preview?.url ?? config.verify?.app?.url;
      if (target) {
        const proxy = await startPreviewProxy({
          target,
          port: actualPort + 1,
          host,
          onLens: async (lens) => {
            const prompt = [
              'UI change request captured with Slipway Lens (user clicked an element in the running app).',
              `Page: ${lens.page}`,
              `Element selector: ${lens.selector}`,
              lens.component ? `React component: ${lens.component}` : null,
              lens.source ? `Source hint: ${lens.source.file}:${lens.source.line}` : null,
              `Element HTML: ${lens.outerHTML}`,
              '',
              `Instruction: ${lens.instruction}`,
              '',
              'Locate the code that renders this element and implement the instruction.',
            ]
              .filter((l) => l !== null)
              .join('\n');
            const card = db.createCard({ title: `Lens: ${lens.instruction.slice(0, 60)}`, prompt });
            hub.broadcast('card_update', card);
          },
        });
        previewUrl = proxy.url;
        closePreview = proxy.close;
      }
    } catch {
      // malformed config or occupied port: preview is optional
    }
  };

  app.get('/api/project', async () => ({
    projectDir,
    name: projectDir.split('/').filter(Boolean).pop(),
    previewUrl,
  }));

  // How to start the program built in this project — always available so the
  // user never has to guess. GET describes it; POST launches it in a terminal.
  app.get('/api/runinfo', async () => detectRunInfo(projectDir));

  app.post('/api/run', async (_req, reply) => {
    const info = detectRunInfo(projectDir);
    if (!info.command) return reply.code(400).send({ error: info.note });
    const name = projectDir.split('/').filter(Boolean).pop() ?? 'app';
    // The user's interactive shell may not have node/npm on PATH (e.g. a
    // user-local Node install). Slipway's server runs under that same node, so
    // prepend its bin dir — this makes `npm`/`node`/`npx` resolve in the
    // launched terminal regardless of the user's shell config.
    const nodeBin = dirname(process.execPath);
    const script =
      `export PATH=${JSON.stringify(nodeBin)}:"$PATH"; ${info.command}` +
      `; echo; echo "[program exited — press Enter to close]"; read _`;
    const opened = openTerminal(`Run: ${name}`, script, info.cwd);
    if (!opened) {
      return reply.code(500).send({ error: `No terminal emulator found. Run it yourself:\n  cd ${info.cwd}\n  ${info.command}` });
    }
    return { ok: true, command: info.command };
  });

  app.get('/api/cards', async () => db.listCards());

  app.post<{
    Body: {
      title?: string;
      prompt?: string;
      permissionMode?: string;
      model?: string;
      effort?: string;
      refine?: boolean;
      account?: string;
      autopilot?: boolean;
    };
  }>('/api/cards', async (req, reply) => {
    const { title, prompt, permissionMode, model, effort, refine, account, autopilot } = req.body ?? {};
    if (!prompt?.trim()) return reply.code(400).send({ error: 'prompt is required' });
    const idea = prompt.trim();
    const card = db.createCard({
      title: (title?.trim() || idea.slice(0, 60)) + (refine ? ' (spec)' : ''),
      prompt: refine ? specCoachPrompt(idea) : idea,
      permissionMode: permissionMode || undefined,
      model: model || undefined,
      effort: effort || undefined,
      kind: refine ? 'spec' : 'task',
      account: account || undefined,
      auto: autopilot === true,
    });
    hub.broadcast('card_update', card);
    return card;
  });

  // Launch a swarm: a coordinator card (kind 'swarm', autopilot) plus the full
  // roster, materialised up front so the whole crew shows on the board straight
  // away. The coordinator then assigns each member a task; the scheduler runs
  // them in parallel waves.
  app.post<{
    Body: {
      brief?: string;
      roster?: { builders?: number; scouts?: number; reviewer?: boolean };
      model?: string;
      effort?: string;
      account?: string;
      mode?: string;
    };
  }>('/api/swarms', async (req, reply) => {
    const { brief, roster, model, effort, account, mode } = req.body ?? {};
    const mission = brief?.trim();
    if (!mission) return reply.code(400).send({ error: 'brief is required' });
    const shape = {
      builders: Math.max(0, Math.min(6, Math.round(roster?.builders ?? 3))),
      scouts: Math.max(0, Math.min(4, Math.round(roster?.scouts ?? 0))),
      reviewer: roster?.reviewer ?? true,
    };
    const card = db.createCard({
      title: mission.slice(0, 60),
      prompt: swarmCoordinatorPrompt(mission, shape),
      permissionMode: mode || undefined,
      model: model || undefined,
      effort: effort || undefined,
      kind: 'swarm',
      role: 'coordinator',
      account: account || undefined,
      auto: true,
    });
    hub.broadcast('card_update', card);

    // Materialise the crew immediately (builders + scouts in wave 0, reviewer in
    // the final wave). Each holds a placeholder task until the coordinator
    // assigns it real work.
    const addMember = (role: string, label: string, wave: number) => {
      const c = db.createCard({
        title: label,
        prompt: SWARM_PLACEHOLDER,
        kind: 'task',
        role,
        parentId: card.id,
        chainOrder: wave,
        auto: true,
        permissionMode: mode || undefined,
        model: model || undefined,
        effort: effort || undefined,
        account: account || undefined,
      });
      hub.broadcast('card_update', c);
    };
    for (let i = 1; i <= shape.builders; i++) addMember('builder', `Builder ${i}`, 0);
    for (let i = 1; i <= shape.scouts; i++) addMember('scout', `Scout ${i}`, 0);
    if (shape.reviewer) addMember('reviewer', 'Reviewer', 1);

    void sessions.start(card);
    return card;
  });

  // Direct a whole swarm at once: broadcast a directive to every roster member.
  // `pause` stops all running members; otherwise the message is steered to each
  // (running members pick it up when they next park; idle ones resume now).
  app.post<{ Params: { id: string }; Body: { message?: string; pause?: boolean } }>(
    '/api/swarms/:id/broadcast',
    async (req, reply) => {
      const coordinator = db.getCard(req.params.id);
      if (!coordinator || coordinator.kind !== 'swarm') {
        return reply.code(404).send({ error: 'swarm not found' });
      }
      const roster = db.childrenOf(coordinator.id);
      if (req.body?.pause) {
        let stopped = 0;
        for (const c of roster) {
          if (sessions.isRunning(c.id)) {
            sessions.stop(c.id);
            stopped++;
          }
        }
        return { action: 'pause', stopped };
      }
      const message = req.body?.message?.trim();
      if (!message) return reply.code(400).send({ error: 'message is required' });
      const result = { resumed: 0, queued: 0, skipped: 0 };
      for (const c of roster) result[sessions.steer(c.id, message)]++;
      return { action: 'directive', ...result };
    }
  );

  app.get('/api/usage', async () => (await getUsage()) ?? { subscription: null, limits: [] });

  app.get('/api/models', async () => getModels());

  app.get('/api/accounts', async () => listAccounts());

  app.post<{ Body: { name?: string } }>('/api/accounts', async (req, reply) => {
    try {
      return createAccount(req.body?.name?.trim() ?? '');
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { name: string } }>('/api/accounts/:name/terminal', async (req, reply) => {
    const opened = openLoginTerminal(req.params.name);
    if (!opened) return reply.code(500).send({ error: 'no terminal emulator found — run the command manually' });
    return { ok: true };
  });

  app.delete<{ Params: { name: string } }>('/api/accounts/:name', async (req, reply) => {
    try {
      deleteAccount(req.params.name);
      return { ok: true };
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Change a card's dispatch settings (model, effort, account, permission
  // mode) between runs — e.g. re-run a Fable card on Opus when quota runs out.
  app.patch<{
    Params: { id: string };
    Body: { model?: string; effort?: string; account?: string; permissionMode?: string };
  }>('/api/cards/:id', async (req, reply) => {
    const card = db.getCard(req.params.id);
    if (!card) return reply.code(404).send({ error: 'card not found' });
    if (sessions.isRunning(card.id)) return reply.code(409).send({ error: 'stop the running session first' });
    const { model, effort, account, permissionMode } = req.body ?? {};
    const fields: Record<string, string | null> = {};
    if (model !== undefined) fields.model = model || null;
    if (effort !== undefined) fields.effort = effort || null;
    if (account !== undefined) fields.account = account || 'auto';
    if (permissionMode !== undefined) fields.permission_mode = permissionMode || 'bypassPermissions';
    // A resumed session is pinned to the model/account it was created with, so
    // switching either would silently keep the old one (e.g. re-running a Fable
    // card on Opus still hits the Fable limit). Drop the session so the next
    // run starts fresh on the new model — the worktree and its files are kept,
    // so the agent picks up from the partial work already on disk.
    const modelChanged = model !== undefined && (model || null) !== card.model;
    const accountChanged = account !== undefined && (account || 'auto') !== card.account;
    if (modelChanged || accountChanged) fields.session_id = null;
    const updated = db.updateCard(card.id, fields);
    hub.broadcast('card_update', updated);
    return updated;
  });

  app.delete<{ Params: { id: string } }>('/api/cards/:id', async (req, reply) => {
    const card = db.getCard(req.params.id);
    if (!card) return reply.code(404).send({ error: 'card not found' });
    if (sessions.isRunning(card.id)) sessions.stop(card.id);
    await worktrees.remove(card);
    db.deleteCard(card.id);
    hub.broadcast('card_removed', { id: card.id });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/cards/:id/start', async (req, reply) => {
    const card = db.getCard(req.params.id);
    if (!card) return reply.code(404).send({ error: 'card not found' });
    if (sessions.isRunning(card.id)) return reply.code(409).send({ error: 'already running' });
    void sessions.start(card);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/cards/:id/stop', async (req, reply) => {
    if (!db.getCard(req.params.id)) return reply.code(404).send({ error: 'card not found' });
    sessions.stop(req.params.id);
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>('/api/cards/:id/events', async (req, reply) => {
    if (!db.getCard(req.params.id)) return reply.code(404).send({ error: 'card not found' });
    return db.listEvents(req.params.id);
  });

  app.get<{ Params: { id: string } }>('/api/cards/:id/diff', async (req, reply) => {
    const card = db.getCard(req.params.id);
    if (!card) return reply.code(404).send({ error: 'card not found' });
    const diff = card.worktree
      ? await branchDiff(card.worktree, card.base_branch!).catch(() => '')
      : await workingTreeDiff(projectDir).catch(() => '');
    return { diff };
  });

  app.post<{ Params: { id: string }; Body: { sha?: string } }>(
    '/api/cards/:id/restore',
    async (req, reply) => {
      const card = db.getCard(req.params.id);
      if (!card) return reply.code(404).send({ error: 'card not found' });
      if (!card.worktree) return reply.code(409).send({ error: 'card has no worktree' });
      if (sessions.isRunning(card.id)) return reply.code(409).send({ error: 'stop the running session first' });
      const sha = req.body?.sha;
      const known = db
        .listEvents(card.id)
        .some((e) => e.type === 'checkpoint' && JSON.parse(e.payload).sha === sha);
      if (!sha || !known) return reply.code(400).send({ error: 'unknown checkpoint sha' });
      await checkpoints.restore(card.worktree, sha);
      const diff = await branchDiff(card.worktree, card.base_branch!).catch(() => '');
      const row = db.addEvent(card.id, 'diff', { diff, restoredTo: sha });
      hub.broadcast('event', row);
      const updated = db.updateCard(card.id, { status: 'review' });
      hub.broadcast('card_update', updated);
      return { ok: true };
    }
  );

  app.post<{ Params: { id: string } }>('/api/cards/:id/accept', async (req, reply) => {
    const card = db.getCard(req.params.id);
    if (!card) return reply.code(404).send({ error: 'card not found' });
    if (card.status !== 'review') return reply.code(409).send({ error: `card is ${card.status}, not review` });
    // Cards from before the project had git wrote directly into the project
    // folder — there is nothing to merge, the changes are already in place.
    if (!card.worktree) {
      const updated = db.updateCard(card.id, { status: 'done' });
      hub.broadcast('card_update', updated);
      return updated;
    }
    try {
      await worktrees.accept(card);
    } catch (err) {
      // Base branch moved under this card (parallel cards touching the same
      // files): hand the conflict to the card's own agent, which merges the
      // base and resolves the markers, then the card returns to Review.
      if (err instanceof MergeConflictError) {
        const row = db.addEvent(card.id, 'conflict', { base: err.base, files: err.files });
        hub.broadcast('event', row);
        void sessions.start(card, conflictResolvePrompt(err));
        return db.getCard(card.id) ?? card;
      }
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
    const updated = db.updateCard(card.id, { status: 'done', worktree: null, branch: null });
    hub.broadcast('card_update', updated);
    return updated;
  });

  app.post<{ Params: { id: string }; Body: { comment?: string } }>(
    '/api/cards/:id/sendback',
    async (req, reply) => {
      const card = db.getCard(req.params.id);
      if (!card) return reply.code(404).send({ error: 'card not found' });
      if (card.status === 'running' || sessions.isRunning(card.id)) {
        return reply.code(409).send({ error: 'card is running' });
      }
      const comment = req.body?.comment?.trim();
      if (!comment) return reply.code(400).send({ error: 'comment is required' });
      void sessions.start(card, `Reviewer feedback on your previous changes:\n\n${comment}`);
      return { ok: true };
    }
  );

  app.post<{ Params: { id: string } }>('/api/cards/:id/discard', async (req, reply) => {
    const card = db.getCard(req.params.id);
    if (!card) return reply.code(404).send({ error: 'card not found' });
    if (sessions.isRunning(card.id)) sessions.stop(card.id);
    await worktrees.remove(card);
    const updated = db.updateCard(card.id, {
      status: 'backlog',
      worktree: null,
      branch: null,
      session_id: null,
    });
    hub.broadcast('card_update', updated);
    return updated;
  });

  app.get('/api/permissions', async () => hub.listPendingPermissions());

  app.post<{ Params: { id: string }; Body: { behavior?: string; message?: string } }>(
    '/api/permissions/:id',
    async (req, reply) => {
      const { behavior, message } = req.body ?? {};
      if (behavior !== 'allow' && behavior !== 'deny') {
        return reply.code(400).send({ error: 'behavior must be allow or deny' });
      }
      const ok = hub.resolvePermission(req.params.id, { behavior, message });
      if (!ok) return reply.code(404).send({ error: 'no such pending permission' });
      return { ok: true };
    }
  );

  await app.listen({ port, host });
  const address = app.server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  await startPreview(actualPort);
  return {
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    close: async () => {
      await closePreview?.().catch(() => {});
      await app.close();
    },
  };
}
