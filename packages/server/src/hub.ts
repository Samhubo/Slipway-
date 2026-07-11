import type { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';

export interface PermissionRequest {
  id: string;
  cardId: string;
  toolName: string;
  input: unknown;
  createdAt: number;
}

type PermissionDecision =
  | { behavior: 'allow' }
  | { behavior: 'deny'; message?: string };

/** Fan-out hub: broadcasts server events to all connected UI clients and
 *  holds pending tool-permission requests until a client answers. */
export class Hub {
  private clients = new Set<WebSocket>();
  private pending = new Map<string, { req: PermissionRequest; resolve: (d: PermissionDecision) => void }>();

  addClient(ws: WebSocket) {
    this.clients.add(ws);
    ws.on('close', () => this.clients.delete(ws));
    // Replay unanswered permission prompts so a fresh/refreshed UI can act on them.
    for (const { req } of this.pending.values()) {
      ws.send(JSON.stringify({ type: 'permission_request', data: req }));
    }
  }

  broadcast(type: string, data: unknown) {
    const msg = JSON.stringify({ type, data });
    for (const ws of this.clients) {
      if (ws.readyState === ws.OPEN) ws.send(msg);
    }
  }

  requestPermission(cardId: string, toolName: string, input: unknown): Promise<PermissionDecision> {
    const req: PermissionRequest = { id: randomUUID(), cardId, toolName, input, createdAt: Date.now() };
    return new Promise((resolve) => {
      this.pending.set(req.id, { req, resolve });
      this.broadcast('permission_request', req);
    });
  }

  resolvePermission(id: string, decision: PermissionDecision): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    entry.resolve(decision);
    this.broadcast('permission_resolved', { id, decision });
    return true;
  }

  listPendingPermissions(): PermissionRequest[] {
    return [...this.pending.values()].map((p) => p.req);
  }
}
