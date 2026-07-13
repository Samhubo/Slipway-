export type CardStatus = 'backlog' | 'running' | 'review' | 'done' | 'failed';

export interface Card {
  id: string;
  title: string;
  prompt: string;
  status: CardStatus;
  permission_mode: string;
  branch: string | null;
  summary: string | null;
  cost_usd: number | null;
  model: string | null;
  effort: string | null;
  kind: string;
  role: string | null;
  account: string;
  auto: number;
  parent_id: string | null;
  chain_order: number | null;
  started_at: number | null;
  finished_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface UsageLimit {
  kind: string;
  label: string;
  percent: number;
  resetsAt: string | null;
}

export interface UsageData {
  subscription: string | null;
  limits: UsageLimit[];
}

export interface EventRow {
  id: number;
  card_id: string;
  type: string;
  payload: string;
  created_at: number;
}

export interface PermissionRequest {
  id: string;
  cardId: string;
  toolName: string;
  input: unknown;
  createdAt: number;
}

export interface Account {
  name: string;
  configDir: string | null;
  loggedIn: boolean;
  usage: UsageData | null;
}

export interface ModelOption {
  value: string;
  label: string;
  description: string;
  effortLevels: string[] | null;
}

export interface Memory {
  name: string;
  title: string;
  category: string;
  summary: string;
  body: string;
  links: string[];
  created: number;
  updated: number;
}

export interface MemoryGraph {
  memories: Memory[];
  links: { source: string; target: string }[];
  orphans: string[];
}

export type WsMessage =
  | { type: 'card_update'; data: Card }
  | { type: 'card_removed'; data: { id: string } }
  | { type: 'event'; data: EventRow }
  | { type: 'permission_request'; data: PermissionRequest }
  | { type: 'permission_resolved'; data: { id: string } }
  | { type: 'memory_update'; data: { name: string; removed?: boolean } };
