import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Card, CardStatus, EventRow, PermissionRequest, WsMessage } from './types';

const STATUS_STYLES: Record<CardStatus, string> = {
  backlog: 'bg-zinc-700 text-zinc-200',
  running: 'bg-blue-600 text-white animate-pulse',
  review: 'bg-amber-500 text-black',
  done: 'bg-emerald-600 text-white',
  failed: 'bg-red-600 text-white',
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? res.statusText);
  return res.json();
}

export default function App() {
  const [cards, setCards] = useState<Card[]>([]);
  const [events, setEvents] = useState<Record<string, EventRow[]>>({});
  const [permissions, setPermissions] = useState<PermissionRequest[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [projectName, setProjectName] = useState('');

  useEffect(() => {
    api<{ name: string }>('/api/project').then((p) => setProjectName(p.name));
    api<Card[]>('/api/cards').then(setCards);
    api<PermissionRequest[]>('/api/permissions').then(setPermissions);
  }, []);

  useEffect(() => {
    let ws: WebSocket;
    let closed = false;
    const connect = () => {
      ws = new WebSocket(`ws://${location.host}/ws`);
      ws.onmessage = (e) => {
        const msg: WsMessage = JSON.parse(e.data);
        if (msg.type === 'card_update') {
          setCards((prev) => {
            const rest = prev.filter((c) => c.id !== msg.data.id);
            return [msg.data, ...rest].sort((a, b) => b.created_at - a.created_at);
          });
        } else if (msg.type === 'event') {
          setEvents((prev) => ({
            ...prev,
            [msg.data.card_id]: [...(prev[msg.data.card_id] ?? []), msg.data],
          }));
        } else if (msg.type === 'permission_request') {
          setPermissions((prev) =>
            prev.some((p) => p.id === msg.data.id) ? prev : [...prev, msg.data]
          );
        } else if (msg.type === 'permission_resolved') {
          setPermissions((prev) => prev.filter((p) => p.id !== msg.data.id));
        }
      };
      ws.onclose = () => {
        if (!closed) setTimeout(connect, 1500);
      };
    };
    connect();
    return () => {
      closed = true;
      ws?.close();
    };
  }, []);

  const selectCard = useCallback(
    (id: string) => {
      setSelectedId(id);
      api<EventRow[]>(`/api/cards/${id}/events`).then((rows) =>
        setEvents((prev) => ({ ...prev, [id]: rows }))
      );
    },
    []
  );

  const selected = cards.find((c) => c.id === selectedId) ?? null;

  return (
    <div className="flex h-screen">
      <aside className="w-80 shrink-0 border-r border-zinc-800 flex flex-col">
        <header className="px-4 py-3 border-b border-zinc-800">
          <h1 className="text-lg font-semibold tracking-tight">
            ⛵ Slipway <span className="text-zinc-500 text-sm font-normal">/ {projectName}</span>
          </h1>
        </header>
        <NewCardForm onCreated={(card) => selectCard(card.id)} />
        <div className="flex-1 overflow-y-auto px-2 pb-4 space-y-1">
          {cards.map((card) => (
            <button
              key={card.id}
              onClick={() => selectCard(card.id)}
              className={`w-full text-left px-3 py-2 rounded-lg hover:bg-zinc-900 ${
                selectedId === card.id ? 'bg-zinc-900 ring-1 ring-zinc-700' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-sm">{card.title}</span>
                <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${STATUS_STYLES[card.status]}`}>
                  {card.status}
                </span>
              </div>
            </button>
          ))}
          {cards.length === 0 && (
            <p className="text-zinc-500 text-sm px-3 pt-4">No cards yet. Describe a task above.</p>
          )}
        </div>
      </aside>
      <main className="flex-1 overflow-hidden">
        {selected ? (
          <SessionView
            card={selected}
            events={events[selected.id] ?? []}
            permissions={permissions.filter((p) => p.cardId === selected.id)}
          />
        ) : (
          <div className="h-full flex items-center justify-center text-zinc-600">
            Select or create a card to begin
          </div>
        )}
      </main>
    </div>
  );
}

function NewCardForm({ onCreated }: { onCreated: (card: Card) => void }) {
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!prompt.trim() || busy) return;
    setBusy(true);
    try {
      const card = await api<Card>('/api/cards', {
        method: 'POST',
        body: JSON.stringify({ prompt }),
      });
      setPrompt('');
      onCreated(card);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-3 border-b border-zinc-800 space-y-2">
      <textarea
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
        }}
        placeholder="Describe a task for the agent…"
        rows={3}
        className="w-full resize-none rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-2 text-sm placeholder-zinc-600 focus:outline-none focus:ring-1 focus:ring-blue-600"
      />
      <button
        onClick={submit}
        disabled={!prompt.trim() || busy}
        className="w-full rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 py-1.5 text-sm font-medium"
      >
        Create card
      </button>
    </div>
  );
}

function SessionView({
  card,
  events,
  permissions,
}: {
  card: Card;
  events: EventRow[];
  permissions: PermissionRequest[];
}) {
  const feedRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    feedRef.current?.scrollTo({ top: feedRef.current.scrollHeight });
  }, [events.length, permissions.length]);

  const diff = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'diff') return JSON.parse(events[i].payload).diff as string;
    }
    return null;
  }, [events]);

  return (
    <div className="h-full flex flex-col">
      <header className="px-6 py-4 border-b border-zinc-800 flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h2 className="font-semibold truncate">{card.title}</h2>
          <p className="text-xs text-zinc-500 truncate">{card.prompt}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {card.cost_usd != null && (
            <span className="text-xs text-zinc-500">${card.cost_usd.toFixed(4)}</span>
          )}
          <span className={`text-xs px-2 py-1 rounded-full ${STATUS_STYLES[card.status]}`}>
            {card.status}
          </span>
          {card.status === 'backlog' || card.status === 'failed' ? (
            <button
              onClick={() => api(`/api/cards/${card.id}/start`, { method: 'POST' })}
              className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-sm font-medium"
            >
              ▶ Run
            </button>
          ) : card.status === 'running' ? (
            <button
              onClick={() => api(`/api/cards/${card.id}/stop`, { method: 'POST' })}
              className="rounded-lg bg-red-700 hover:bg-red-600 px-3 py-1.5 text-sm font-medium"
            >
              ■ Stop
            </button>
          ) : null}
        </div>
      </header>

      <div ref={feedRef} className="flex-1 overflow-y-auto px-6 py-4 space-y-3">
        {events.map((ev) => (
          <EventItem key={ev.id} event={ev} />
        ))}
        {permissions.map((p) => (
          <PermissionBanner key={p.id} req={p} />
        ))}
        {diff != null && diff !== '' && <DiffView diff={diff} />}
      </div>
    </div>
  );
}

function PermissionBanner({ req }: { req: PermissionRequest }) {
  const answer = (behavior: 'allow' | 'deny') =>
    api(`/api/permissions/${req.id}`, { method: 'POST', body: JSON.stringify({ behavior }) });
  return (
    <div className="rounded-xl border border-amber-600/50 bg-amber-950/40 p-4">
      <p className="text-sm font-medium text-amber-300 mb-1">
        Agent wants to use <code className="font-mono">{req.toolName}</code>
      </p>
      <pre className="text-xs text-zinc-400 max-h-40 overflow-auto whitespace-pre-wrap mb-3">
        {JSON.stringify(req.input, null, 2)}
      </pre>
      <div className="flex gap-2">
        <button
          onClick={() => answer('allow')}
          className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-4 py-1.5 text-sm font-medium"
        >
          Allow
        </button>
        <button
          onClick={() => answer('deny')}
          className="rounded-lg bg-zinc-700 hover:bg-zinc-600 px-4 py-1.5 text-sm font-medium"
        >
          Deny
        </button>
      </div>
    </div>
  );
}

function EventItem({ event }: { event: EventRow }) {
  const payload = useMemo(() => JSON.parse(event.payload), [event.payload]);

  if (event.type === 'error') {
    return <div className="text-sm text-red-400">✖ {payload.message}</div>;
  }
  if (event.type !== 'sdk') return null;

  const msg = payload;
  if (msg.type === 'system' && msg.subtype === 'init') {
    return (
      <div className="text-xs text-zinc-500">
        session started · model {msg.model} · {msg.cwd}
      </div>
    );
  }
  if (msg.type === 'assistant') {
    const blocks = msg.message?.content ?? [];
    return (
      <div className="space-y-2">
        {blocks.map((b: any, i: number) =>
          b.type === 'text' ? (
            <p key={i} className="text-sm whitespace-pre-wrap leading-relaxed">
              {b.text}
            </p>
          ) : b.type === 'tool_use' ? (
            <ToolChip key={i} name={b.name} input={b.input} />
          ) : null
        )}
      </div>
    );
  }
  if (msg.type === 'result') {
    return (
      <div className="text-xs text-zinc-500 border-t border-zinc-800 pt-2">
        {msg.subtype === 'success' ? '✓ finished' : `✖ ${msg.subtype}`} · {msg.num_turns} turns ·{' '}
        {(msg.duration_ms / 1000).toFixed(1)}s
        {msg.total_cost_usd != null && <> · ${msg.total_cost_usd.toFixed(4)}</>}
      </div>
    );
  }
  return null;
}

function ToolChip({ name, input }: { name: string; input: Record<string, unknown> }) {
  const [open, setOpen] = useState(false);
  const summary =
    (input?.command as string) ??
    (input?.file_path as string) ??
    (input?.pattern as string) ??
    '';
  return (
    <div className="rounded-lg bg-zinc-900 border border-zinc-800">
      <button
        onClick={() => setOpen(!open)}
        className="w-full text-left px-3 py-1.5 text-xs font-mono text-zinc-400 truncate"
      >
        <span className="text-blue-400">{name}</span> {summary}
      </button>
      {open && (
        <pre className="px-3 pb-2 text-xs text-zinc-500 max-h-48 overflow-auto whitespace-pre-wrap">
          {JSON.stringify(input, null, 2)}
        </pre>
      )}
    </div>
  );
}

function DiffView({ diff }: { diff: string }) {
  return (
    <div className="rounded-xl border border-zinc-800 overflow-hidden">
      <div className="px-3 py-2 bg-zinc-900 text-xs font-medium text-zinc-400">Changes</div>
      <pre className="text-xs overflow-auto max-h-[50vh] p-3 font-mono leading-relaxed">
        {diff.split('\n').map((line, i) => (
          <div
            key={i}
            className={
              line.startsWith('+') && !line.startsWith('+++')
                ? 'text-emerald-400'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'text-red-400'
                  : line.startsWith('@@') || line.startsWith('diff ')
                    ? 'text-blue-400'
                    : 'text-zinc-400'
            }
          >
            {line || ' '}
          </div>
        ))}
      </pre>
    </div>
  );
}
