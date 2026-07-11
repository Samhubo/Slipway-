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

export interface PermissionRequest {
  id: string;
  cardId: string;
  toolName: string;
  input: unknown;
  createdAt: number;
}

export type WsMessage =
  | { type: 'card_update'; data: Card }
  | { type: 'event'; data: EventRow }
  | { type: 'permission_request'; data: PermissionRequest }
  | { type: 'permission_resolved'; data: { id: string } };
