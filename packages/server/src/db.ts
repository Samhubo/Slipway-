import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export type CardStatus = 'backlog' | 'running' | 'review' | 'done' | 'failed';

export interface Card {
  id: string;
  title: string;
  prompt: string;
  status: CardStatus;
  permission_mode: string;
  branch: string | null;
  worktree: string | null;
  base_branch: string | null;
  summary: string | null;
  cost_usd: number | null;
  session_id: string | null;
  model: string | null;
  effort: string | null;
  kind: string; // 'task' | 'spec'
  account: string; // 'auto' | 'default' | account name
  parent_id: string | null; // spec card that spawned this one
  auto: number; // 1 = autopilot: auto-dispatch, reviewer-gate, auto-accept
  chain_order: number | null;
  auto_retries: number;
  started_at: number | null;
  finished_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface EventRow {
  id: number;
  card_id: string;
  type: string;
  payload: string;
  created_at: number;
}

export class Db {
  private db: Database.Database;

  constructor(projectDir: string) {
    const dir = join(projectDir, '.slipway');
    mkdirSync(dir, { recursive: true });
    this.db = new Database(join(dir, 'slipway.db'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'backlog',
        permission_mode TEXT NOT NULL DEFAULT 'acceptEdits',
        branch TEXT,
        worktree TEXT,
        base_branch TEXT,
        summary TEXT,
        cost_usd REAL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_card ON events(card_id, id);
    `);
    for (const ddl of [
      'ALTER TABLE cards ADD COLUMN session_id TEXT',
      'ALTER TABLE cards ADD COLUMN model TEXT',
      'ALTER TABLE cards ADD COLUMN effort TEXT',
      'ALTER TABLE cards ADD COLUMN started_at INTEGER',
      'ALTER TABLE cards ADD COLUMN finished_at INTEGER',
      "ALTER TABLE cards ADD COLUMN kind TEXT NOT NULL DEFAULT 'task'",
      "ALTER TABLE cards ADD COLUMN account TEXT NOT NULL DEFAULT 'auto'",
      'ALTER TABLE cards ADD COLUMN parent_id TEXT',
      'ALTER TABLE cards ADD COLUMN auto INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE cards ADD COLUMN chain_order INTEGER',
      'ALTER TABLE cards ADD COLUMN auto_retries INTEGER NOT NULL DEFAULT 0',
    ]) {
      try {
        this.db.exec(ddl);
      } catch {
        // column already exists
      }
    }
  }

  createCard(input: {
    title: string;
    prompt: string;
    permissionMode?: string;
    model?: string;
    effort?: string;
    kind?: string;
    account?: string;
    parentId?: string;
    auto?: boolean;
    chainOrder?: number;
  }): Card {
    const now = Date.now();
    const card: Card = {
      id: randomUUID().slice(0, 8),
      title: input.title,
      prompt: input.prompt,
      status: 'backlog',
      permission_mode: input.permissionMode ?? 'bypassPermissions',
      branch: null,
      worktree: null,
      base_branch: null,
      summary: null,
      cost_usd: null,
      session_id: null,
      model: input.model ?? null,
      effort: input.effort ?? null,
      kind: input.kind ?? 'task',
      account: input.account ?? 'auto',
      parent_id: input.parentId ?? null,
      auto: input.auto ? 1 : 0,
      chain_order: input.chainOrder ?? null,
      auto_retries: 0,
      started_at: null,
      finished_at: null,
      created_at: now,
      updated_at: now,
    };
    this.db
      .prepare(
        `INSERT INTO cards (id, title, prompt, status, permission_mode, model, effort, kind, account, parent_id, auto, chain_order, auto_retries, created_at, updated_at)
         VALUES (@id, @title, @prompt, @status, @permission_mode, @model, @effort, @kind, @account, @parent_id, @auto, @chain_order, @auto_retries, @created_at, @updated_at)`
      )
      .run(card);
    return card;
  }

  getCard(id: string): Card | undefined {
    return this.db.prepare('SELECT * FROM cards WHERE id = ?').get(id) as Card | undefined;
  }

  listCards(): Card[] {
    return this.db.prepare('SELECT * FROM cards ORDER BY created_at DESC').all() as Card[];
  }

  updateCard(id: string, fields: Partial<Card>): Card | undefined {
    const allowed = [
      'status', 'branch', 'worktree', 'base_branch', 'summary', 'cost_usd', 'permission_mode',
      'prompt', 'title', 'session_id', 'model', 'effort', 'started_at', 'finished_at', 'account', 'auto_retries',
    ];
    const keys = Object.keys(fields).filter((k) => allowed.includes(k));
    if (keys.length === 0) return this.getCard(id);
    const sets = keys.map((k) => `${k} = @${k}`).join(', ');
    this.db
      .prepare(`UPDATE cards SET ${sets}, updated_at = @updated_at WHERE id = @id`)
      .run({ ...fields, id, updated_at: Date.now() });
    return this.getCard(id);
  }

  addEvent(cardId: string, type: string, payload: unknown): EventRow {
    const created = Date.now();
    const info = this.db
      .prepare('INSERT INTO events (card_id, type, payload, created_at) VALUES (?, ?, ?, ?)')
      .run(cardId, type, JSON.stringify(payload), created);
    return {
      id: Number(info.lastInsertRowid),
      card_id: cardId,
      type,
      payload: JSON.stringify(payload),
      created_at: created,
    };
  }

  /** Next queued card of an autopilot chain, in build order. */
  nextChild(parentId: string): Card | undefined {
    return this.db
      .prepare(
        "SELECT * FROM cards WHERE parent_id = ? AND status = 'backlog' ORDER BY chain_order ASC, created_at ASC LIMIT 1"
      )
      .get(parentId) as Card | undefined;
  }

  countChildren(parentId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM cards WHERE parent_id = ?').get(parentId) as { n: number };
    return row.n;
  }

  deleteCard(id: string): void {
    this.db.prepare('DELETE FROM events WHERE card_id = ?').run(id);
    this.db.prepare('DELETE FROM cards WHERE id = ?').run(id);
  }

  listEvents(cardId: string): EventRow[] {
    return this.db.prepare('SELECT * FROM events WHERE card_id = ? ORDER BY id').all(cardId) as EventRow[];
  }
}
