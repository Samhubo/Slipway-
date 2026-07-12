import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Account, Card, CardStatus, EventRow, ModelOption, PermissionRequest, WsMessage } from './types';

const MODES = [
  { value: 'bypassPermissions', label: 'Auto (no prompts)' },
  { value: 'acceptEdits', label: 'Accept edits' },
  { value: 'default', label: 'Ask everything' },
  { value: 'plan', label: 'Plan only' },
];
const ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function fmtDur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Re-renders every second while active — drives the elapsed-time tickers. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/** Median duration of finished cards — an honest "typically takes" estimate. */
function typicalDuration(cards: Card[]): number | null {
  const durations = cards
    .filter((c) => c.started_at && c.finished_at && c.finished_at > c.started_at)
    .map((c) => c.finished_at! - c.started_at!)
    .sort((a, b) => a - b);
  if (durations.length === 0) return null;
  return durations[Math.floor(durations.length / 2)];
}

const STATUS_STYLES: Record<CardStatus, string> = {
  backlog: 'bg-zinc-700 text-zinc-200',
  running: 'bg-blue-600 text-white animate-pulse',
  review: 'bg-amber-500 text-black',
  done: 'bg-emerald-600 text-white',
  failed: 'bg-red-600 text-white',
};

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    // Only claim a JSON body when there is one: Fastify 400s on an empty
    // body with a JSON content-type.
    ...(init?.body ? { headers: { 'Content-Type': 'application/json' } } : {}),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new Error(data?.error ?? data?.message ?? res.statusText);
  }
  return res.json();
}

export default function App() {
  const [cards, setCards] = useState<Card[]>([]);
  const [events, setEvents] = useState<Record<string, EventRow[]>>({});
  const [permissions, setPermissions] = useState<PermissionRequest[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [projectName, setProjectName] = useState('');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);

  const loadAccounts = useCallback(() => {
    api<Account[]>('/api/accounts').then(setAccounts).catch(() => {});
  }, []);
  useEffect(() => {
    loadAccounts();
    const t = setInterval(loadAccounts, 60_000);
    return () => clearInterval(t);
  }, [loadAccounts]);

  const statusRef = useRef<Record<string, CardStatus>>({});

  useEffect(() => {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission();
    }
    api<{ name: string; previewUrl: string | null }>('/api/project').then((p) => {
      setProjectName(p.name);
      setPreviewUrl(p.previewUrl);
    });
    api<Card[]>('/api/cards').then(setCards);
    api<PermissionRequest[]>('/api/permissions').then(setPermissions);
    api<ModelOption[]>('/api/models').then(setModels).catch(() => {});
  }, []);

  useEffect(() => {
    let ws: WebSocket;
    let closed = false;
    const connect = () => {
      ws = new WebSocket(`ws://${location.host}/ws`);
      const notify = (title: string, body: string) => {
        if (document.hasFocus()) return;
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification(title, { body, silent: false });
        }
      };
      ws.onmessage = (e) => {
        const msg: WsMessage = JSON.parse(e.data);
        if (msg.type === 'card_update') {
          const prev = statusRef.current[msg.data.id];
          statusRef.current[msg.data.id] = msg.data.status;
          if (prev === 'running' && msg.data.status === 'review') {
            notify('⛵ Ready for review', msg.data.title);
          } else if (prev === 'running' && msg.data.status === 'failed') {
            notify('⛵ Card failed', msg.data.title);
          }
          setCards((prev) => {
            const rest = prev.filter((c) => c.id !== msg.data.id);
            return [msg.data, ...rest].sort((a, b) => b.created_at - a.created_at);
          });
        } else if (msg.type === 'permission_request') {
          notify('⛵ Agent is waiting for permission', `${msg.data.toolName} — click to review`);
          setPermissions((prev) =>
            prev.some((p) => p.id === msg.data.id) ? prev : [...prev, msg.data]
          );
        } else if (msg.type === 'event') {
          setEvents((prev) => ({
            ...prev,
            [msg.data.card_id]: [...(prev[msg.data.card_id] ?? []), msg.data],
          }));
        } else if (msg.type === 'permission_resolved') {
          setPermissions((prev) => prev.filter((p) => p.id !== msg.data.id));
        } else if (msg.type === 'card_removed') {
          setCards((prev) => prev.filter((c) => c.id !== msg.data.id));
          setPermissions((prev) => prev.filter((p) => p.cardId !== msg.data.id));
          setSelectedId((sel) => (sel === msg.data.id ? null : sel));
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
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-lg font-semibold tracking-tight">
              ⛵ Slipway <span className="text-zinc-500 text-sm font-normal">/ {projectName}</span>
            </h1>
            <RunAppButton />
          </div>
          {previewUrl && (
            <div className="flex gap-1 mt-2">
              <button
                onClick={() => {
                  setShowPreview(false);
                  setSelectedId(null);
                }}
                className={`text-xs px-2.5 py-1 rounded-full ${!showPreview ? 'bg-zinc-700' : 'bg-zinc-900 text-zinc-500'}`}
              >
                Board
              </button>
              <button
                onClick={() => {
                  setShowPreview(true);
                  setSelectedId(null);
                }}
                className={`text-xs px-2.5 py-1 rounded-full ${showPreview ? 'bg-zinc-700' : 'bg-zinc-900 text-zinc-500'}`}
              >
                Preview + Lens
              </button>
            </div>
          )}
        </header>
        <NewCardForm models={models} accounts={accounts} onCreated={(card) => selectCard(card.id)} />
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
        <AccountsPanel accounts={accounts} onChanged={loadAccounts} />
      </aside>
      <main className="flex-1 overflow-hidden">
        {selected ? (
          <SessionView
            card={selected}
            events={events[selected.id] ?? []}
            permissions={permissions.filter((p) => p.cardId === selected.id)}
            onBack={() => setSelectedId(null)}
            typicalMs={typicalDuration(cards)}
            models={models}
            accounts={accounts}
          />
        ) : showPreview && previewUrl ? (
          <iframe src={previewUrl} className="w-full h-full border-0 bg-white" title="Preview" />
        ) : (
          <Board cards={cards} onSelect={selectCard} />
        )}
      </main>
    </div>
  );
}

const SELECT_CLS =
  'flex-1 min-w-0 rounded-lg bg-zinc-900 border border-zinc-800 px-1.5 py-1 text-xs text-zinc-300 focus:outline-none';

interface RunInfo {
  command: string | null;
  cwd: string;
  note: string;
}

/** Always-visible "how to start this program" control. Shows the detected
 *  command (with copy) and can launch it in a real terminal window. */
function RunAppButton() {
  const [info, setInfo] = useState<RunInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [launchMsg, setLaunchMsg] = useState<string | null>(null);

  useEffect(() => {
    api<RunInfo>('/api/runinfo').then(setInfo).catch(() => {});
  }, []);

  const copy = () => {
    if (!info?.command) return;
    navigator.clipboard.writeText(`cd ${info.cwd}\n${info.command}`).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  const launch = async () => {
    setLaunchMsg('Opening a terminal…');
    try {
      await api('/api/run', { method: 'POST' });
      setLaunchMsg('Launched in a new terminal window.');
    } catch (err) {
      setLaunchMsg(err instanceof Error ? err.message : String(err));
    }
    setTimeout(() => setLaunchMsg(null), 6000);
  };

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        title="How to start the program built in this project"
        className="text-xs px-2.5 py-1 rounded-full bg-emerald-700 hover:bg-emerald-600 font-medium shrink-0"
      >
        ▶ Run app
      </button>
      {open && (
        <div className="absolute right-0 top-8 z-20 w-80 rounded-xl border border-zinc-700 bg-zinc-900 shadow-xl p-3 space-y-2">
          <p className="text-xs text-zinc-400">How to start this program</p>
          {info?.command ? (
            <>
              <code className="block text-xs bg-black/50 rounded-lg px-2 py-1.5 text-emerald-300 whitespace-pre-wrap break-all">
                cd {info.cwd}
                {'\n'}
                {info.command}
              </code>
              <p className="text-[11px] text-zinc-500">{info.note}</p>
              <div className="flex gap-1.5 pt-1">
                <button
                  onClick={launch}
                  className="flex-1 text-xs rounded-lg bg-emerald-700 hover:bg-emerald-600 px-2 py-1.5 font-medium"
                >
                  Open in terminal
                </button>
                <button
                  onClick={copy}
                  className="text-xs rounded-lg bg-zinc-800 hover:bg-zinc-700 px-2 py-1.5"
                >
                  {copied ? 'Copied ✓' : 'Copy'}
                </button>
              </div>
            </>
          ) : (
            <p className="text-xs text-zinc-500">{info?.note ?? 'Detecting…'}</p>
          )}
          {launchMsg && <p className="text-[11px] text-zinc-400 whitespace-pre-wrap">{launchMsg}</p>}
        </div>
      )}
    </div>
  );
}

/** Inline model/effort/account switch on a card's header. Lets you re-run a
 *  card on a different model — e.g. move a Fable card to Opus when Fable's
 *  weekly quota is exhausted. Disabled while the card is running. */
function ModelPicker({ card, models, accounts }: { card: Card; models: ModelOption[]; accounts: Account[] }) {
  const [open, setOpen] = useState(false);
  const running = card.status === 'running';
  const patch = (body: Record<string, string>) =>
    api(`/api/cards/${card.id}`, { method: 'PATCH', body: JSON.stringify(body) }).catch((err) => alert(err.message));

  const info = models.find((m) => m.value === card.model);
  const effortLevels = !card.model || !info ? ALL_EFFORTS : info.effortLevels;
  const loggedIn = accounts.filter((a) => a.loggedIn);
  const label =
    [card.model || 'default', card.effort, card.account !== 'default' && card.account !== 'auto' ? `@${card.account}` : null]
      .filter(Boolean)
      .join(' · ');

  if (!open) {
    return (
      <button
        onClick={() => !running && setOpen(true)}
        disabled={running}
        title={running ? 'Stop the session to change the model' : 'Change model / effort / account, then re-run'}
        className="text-xs text-zinc-500 hover:text-zinc-200 border border-zinc-800 hover:border-zinc-600 rounded-lg px-2 py-1 disabled:opacity-40 disabled:cursor-default"
      >
        {label} ✎
      </button>
    );
  }
  return (
    <div className="flex items-center gap-1">
      <select
        value={card.model ?? ''}
        onChange={(e) => patch({ model: e.target.value })}
        className={SELECT_CLS}
        title="Model"
      >
        <option value="">Default model</option>
        {models
          .filter((m) => m.value !== 'default')
          .map((m) => (
            <option key={m.value} value={m.value} title={m.description}>
              {m.label}
            </option>
          ))}
      </select>
      <select
        value={effortLevels === null ? '' : card.effort ?? ''}
        onChange={(e) => patch({ effort: e.target.value })}
        disabled={effortLevels === null}
        className={`${SELECT_CLS} disabled:opacity-40`}
        title={effortLevels === null ? 'This model has no effort control' : 'Effort'}
      >
        <option value="">Default effort</option>
        {(effortLevels ?? []).map((l) => (
          <option key={l} value={l}>
            {l[0].toUpperCase() + l.slice(1)}
          </option>
        ))}
      </select>
      {loggedIn.length > 1 && (
        <select value={card.account} onChange={(e) => patch({ account: e.target.value })} className={SELECT_CLS} title="Account">
          <option value="auto">Auto</option>
          {loggedIn.map((a) => (
            <option key={a.name} value={a.name}>{a.name}</option>
          ))}
        </select>
      )}
      <button
        onClick={() => setOpen(false)}
        className="text-xs text-zinc-500 hover:text-zinc-200 px-1"
        title="Changing the model starts a fresh run on the new model (keeps the files already written). Then click Run."
      >
        ✓
      </button>
    </div>
  );
}

function NewCardForm({
  models,
  accounts,
  onCreated,
}: {
  models: ModelOption[];
  accounts: Account[];
  onCreated: (card: Card) => void;
}) {
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState('bypassPermissions');
  const [model, setModel] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [effort, setEffort] = useState('');
  const [account, setAccount] = useState('auto');
  const [refine, setRefine] = useState(false);
  const [autopilot, setAutopilot] = useState(false);
  const [busy, setBusy] = useState(false);
  const loggedIn = accounts.filter((a) => a.loggedIn);

  const selectedInfo = models.find((m) => m.value === model);
  // Unknown (custom/default) models keep the full effort list; known models
  // get exactly what they support.
  const effortLevels = model === 'custom' || !selectedInfo ? ALL_EFFORTS : selectedInfo.effortLevels;
  const effortDisabled = effortLevels === null;

  const submit = async () => {
    if (!prompt.trim() || busy) return;
    setBusy(true);
    try {
      const card = await api<Card>('/api/cards', {
        method: 'POST',
        body: JSON.stringify({
          prompt,
          permissionMode: mode,
          model: model === 'custom' ? customModel.trim() : model,
          effort: effortDisabled ? '' : effort,
          refine,
          account,
          autopilot,
        }),
      });
      setPrompt('');
      setRefine(false);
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
      <div className="flex gap-1.5">
        <select value={mode} onChange={(e) => setMode(e.target.value)} className={SELECT_CLS} title="Permission mode">
          {MODES.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <select
          value={model}
          onChange={(e) => setModel(e.target.value)}
          className={SELECT_CLS}
          title={selectedInfo?.description || 'Model'}
        >
          <option value="">Default model</option>
          {models
            .filter((m) => m.value !== 'default')
            .map((m) => (
              <option key={m.value} value={m.value} title={m.description}>
                {m.label}
              </option>
            ))}
          <option value="custom">Custom…</option>
        </select>
        <select
          value={effortDisabled ? '' : effort}
          onChange={(e) => setEffort(e.target.value)}
          disabled={effortDisabled}
          className={`${SELECT_CLS} disabled:opacity-40`}
          title={effortDisabled ? 'This model has no effort control' : 'Effort'}
        >
          <option value="">Default effort</option>
          {(effortLevels ?? []).map((l) => (
            <option key={l} value={l}>
              {l[0].toUpperCase() + l.slice(1)}
            </option>
          ))}
        </select>
      </div>
      {loggedIn.length > 1 && (
        <select value={account} onChange={(e) => setAccount(e.target.value)} className={`${SELECT_CLS} w-full`} title="Claude account">
          <option value="auto">Auto — least-loaded account</option>
          {loggedIn.map((a) => (
            <option key={a.name} value={a.name}>
              {a.name}
              {a.usage?.limits.find((l) => l.kind === 'session')
                ? ` (5h: ${Math.round(a.usage.limits.find((l) => l.kind === 'session')!.percent)}%)`
                : ''}
            </option>
          ))}
        </select>
      )}
      {model === 'custom' && (
        <input
          value={customModel}
          onChange={(e) => setCustomModel(e.target.value)}
          placeholder="exact model id, e.g. claude-opus-4-7 or claude-sonnet-4-6"
          className="w-full rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-1.5 text-xs placeholder-zinc-600 focus:outline-none focus:ring-1 focus:ring-blue-600 font-mono"
        />
      )}
      <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={refine}
          onChange={(e) => setRefine(e.target.checked)}
          className="accent-blue-600"
        />
        🎯 Spec Coach — clarify first, then generate a batch of small cards
      </label>
      <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={autopilot}
          onChange={(e) => setAutopilot(e.target.checked)}
          className="accent-blue-600"
        />
        🚀 Autopilot — reviewer agent gates each card; approved work merges itself
      </label>
      <button
        onClick={submit}
        disabled={!prompt.trim() || busy}
        className="w-full rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 py-1.5 text-sm font-medium"
      >
        {refine ? 'Start spec session' : 'Create card'}
      </button>
    </div>
  );
}

function UsageBar({ label, percent, resetsAt }: { label: string; percent: number; resetsAt: string | null }) {
  const color = percent >= 90 ? 'bg-red-500' : percent >= 70 ? 'bg-amber-500' : 'bg-emerald-600';
  const resetIn = resetsAt ? fmtDur(new Date(resetsAt).getTime() - Date.now()) : null;
  return (
    <div title={resetIn ? `resets in ${resetIn}` : undefined}>
      <div className="flex justify-between text-[11px] text-zinc-400 mb-0.5">
        <span className="truncate">{label}</span>
        <span>{Math.round(percent)}%</span>
      </div>
      <div className="h-1.5 rounded-full bg-zinc-800 overflow-hidden">
        <div className={`h-full ${color}`} style={{ width: `${Math.min(100, percent)}%` }} />
      </div>
    </div>
  );
}

function AccountsPanel({ accounts, onChanged }: { accounts: Account[]; onChanged: () => void }) {
  const [pending, setPending] = useState<{ name: string; command: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');

  // While a login is pending, poll fast so the panel flips as soon as the
  // user finishes the OAuth dance in the terminal.
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(onChanged, 5000);
    return () => clearInterval(t);
  }, [pending, onChanged]);
  useEffect(() => {
    if (pending && accounts.some((a) => a.name === pending.name && a.loggedIn)) setPending(null);
  }, [accounts, pending]);

  const addAccount = async () => {
    const name = newName.trim();
    if (!name) return;
    try {
      const created = await api<{ name: string; command: string }>('/api/accounts', {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
      setPending(created);
      setAdding(false);
      setNewName('');
      api(`/api/accounts/${created.name}/terminal`, { method: 'POST' }).catch(() => {});
    } catch (err) {
      alert((err as Error).message);
    }
  };

  const multi = accounts.length > 1;
  return (
    <div className="px-4 py-3 border-t border-zinc-800 space-y-3 max-h-72 overflow-y-auto">
      <div className="flex items-center justify-between">
        <p className="text-[10px] uppercase tracking-wide text-zinc-500">Claude accounts</p>
        <button onClick={() => setAdding(!adding)} className="text-[11px] text-blue-400 hover:text-blue-300">
          {adding ? 'cancel' : '＋ add'}
        </button>
      </div>
      {adding && (
        <div className="flex gap-1.5">
          <input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && addAccount()}
            placeholder="name, e.g. work"
            className="flex-1 min-w-0 rounded-lg bg-zinc-900 border border-zinc-800 px-2 py-1 text-xs placeholder-zinc-600 focus:outline-none focus:ring-1 focus:ring-blue-600"
          />
          <button
            onClick={addAccount}
            disabled={!newName.trim()}
            className="rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 px-2.5 text-xs font-medium"
          >
            Log in
          </button>
        </div>
      )}
      {accounts.map((account) => {
        const limits = account.usage?.limits ?? [];
        // With several accounts, keep it compact: session + overall weekly.
        const shown = multi ? limits.filter((l) => l.kind === 'session' || l.kind === 'weekly_all') : limits;
        return (
          <div key={account.name} className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-zinc-300 font-medium">
                {account.name}
                {account.usage?.subscription && <span className="text-zinc-500"> · {account.usage.subscription}</span>}
              </span>
              <span className="flex items-center gap-1.5">
                {!account.loggedIn && <span className="text-amber-400">not logged in</span>}
                {account.name !== 'default' && (
                  <button
                    onClick={() => {
                      if (window.confirm(`Remove account "${account.name}" (logs it out of Slipway)?`)) {
                        api(`/api/accounts/${account.name}`, { method: 'DELETE' }).then(onChanged);
                      }
                    }}
                    className="text-zinc-600 hover:text-red-400"
                  >
                    ✕
                  </button>
                )}
              </span>
            </div>
            {shown.map((l) => (
              <UsageBar key={l.kind + l.label} label={l.label} percent={l.percent} resetsAt={l.resetsAt} />
            ))}
          </div>
        );
      })}
      {pending && (
        <div className="rounded-lg border border-blue-700/50 bg-blue-950/30 p-2.5 space-y-1.5">
          <p className="text-[11px] text-blue-300">
            A terminal should have opened for <b>{pending.name}</b>. Finish the login there — this panel updates
            automatically. If no terminal appeared, run:
          </p>
          <code className="block text-[10px] text-zinc-300 break-all select-all">{pending.command}</code>
        </div>
      )}
    </div>
  );
}

const COLUMNS: { title: string; statuses: CardStatus[] }[] = [
  { title: 'Backlog', statuses: ['backlog', 'failed'] },
  { title: 'Running', statuses: ['running'] },
  { title: 'Review', statuses: ['review'] },
  { title: 'Done', statuses: ['done'] },
];

function Board({ cards, onSelect }: { cards: Card[]; onSelect: (id: string) => void }) {
  return (
    <div className="h-full grid grid-cols-4 gap-3 p-4 overflow-y-auto">
      {COLUMNS.map((col) => (
        <div
          key={col.title}
          className={`rounded-xl bg-zinc-900/50 border border-zinc-800 flex flex-col min-h-0 ${
            col.title === 'Running' ? 'data-[drop=true]:ring-2 ring-blue-600' : ''
          }`}
          onDragOver={(e) => {
            if (col.title === 'Running') e.preventDefault();
          }}
          onDrop={(e) => {
            if (col.title !== 'Running') return;
            const id = e.dataTransfer.getData('text/slipway-card');
            if (id) api(`/api/cards/${id}/start`, { method: 'POST' }).catch((err) => alert(err.message));
          }}
        >
          <h3 className="px-3 py-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
            {col.title}
            {col.title === 'Running' && (
              <span className="normal-case font-normal tracking-normal"> — drop a card to dispatch</span>
            )}
          </h3>
          <div className="flex-1 overflow-y-auto px-2 pb-2 space-y-2">
            {cards
              .filter((c) => col.statuses.includes(c.status))
              .map((card) => (
                <BoardCard key={card.id} card={card} onSelect={onSelect} />
              ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function BoardCard({ card, onSelect }: { card: Card; onSelect: (id: string) => void }) {
  const draggable = card.status === 'backlog' || card.status === 'failed';
  return (
    <div
      draggable={draggable}
      onDragStart={(e) => e.dataTransfer.setData('text/slipway-card', card.id)}
      onClick={() => onSelect(card.id)}
      className={`rounded-lg bg-zinc-900 border border-zinc-800 p-3 cursor-pointer hover:border-zinc-600 ${
        draggable ? 'cursor-grab' : ''
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="text-sm leading-snug">
          {card.kind === 'spec' && '🎯 '}
          {card.auto === 1 && '🚀 '}
          {card.title}
        </span>
        <span className="flex items-center gap-1 shrink-0">
          <span className={`text-[10px] px-1.5 py-0.5 rounded-full ${STATUS_STYLES[card.status]}`}>
            {card.status}
          </span>
          <DeleteButton card={card} compact />
        </span>
      </div>
      <div className="flex items-center gap-2 mt-1">
        {card.status === 'running' && <Timing card={card} typicalMs={null} />}
        {card.cost_usd != null && (
          <span className="text-[10px] text-zinc-500">${card.cost_usd.toFixed(4)}</span>
        )}
        {(card.model || card.effort) && (
          <span className="text-[10px] text-zinc-600">{[card.model, card.effort].filter(Boolean).join('·')}</span>
        )}
      </div>
      {card.status === 'review' && (
        <div className="flex gap-1.5 mt-2" onClick={(e) => e.stopPropagation()}>
          <ReviewActions card={card} compact onSendBack={() => onSelect(card.id)} />
        </div>
      )}
    </div>
  );
}

function DeleteButton({ card, compact }: { card: Card; compact?: boolean }) {
  const del = (e: React.MouseEvent) => {
    e.stopPropagation();
    const warning =
      card.status === 'running'
        ? `Delete "${card.title}"? The running agent will be stopped and its changes discarded.`
        : card.status === 'review'
          ? `Delete "${card.title}"? Its unmerged changes will be discarded.`
          : `Delete "${card.title}"?`;
    if (window.confirm(warning)) {
      api(`/api/cards/${card.id}`, { method: 'DELETE' }).catch((err) => alert(err.message));
    }
  };
  if (compact) {
    return (
      <button onClick={del} title="Delete card" className="text-zinc-600 hover:text-red-400 text-xs px-0.5">
        ✕
      </button>
    );
  }
  return (
    <button onClick={del} className="rounded-lg bg-zinc-800 hover:bg-red-900 px-3 py-1.5 text-sm font-medium" title="Delete card">
      🗑
    </button>
  );
}

function ReviewActions({
  card,
  compact,
  onSendBack,
}: {
  card: Card;
  compact?: boolean;
  onSendBack?: () => void;
}) {
  const size = compact ? 'px-2 py-1 text-xs' : 'px-3 py-1.5 text-sm';
  const act = (path: string, body?: unknown) =>
    api(`/api/cards/${card.id}/${path}`, {
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined,
    }).catch((err) => alert(err.message));
  return (
    <>
      <button
        onClick={() => act('accept')}
        className={`rounded-lg bg-emerald-600 hover:bg-emerald-500 font-medium ${size}`}
      >
        Accept
      </button>
      {onSendBack && (
        <button
          onClick={onSendBack}
          title="Open the card and reply to the agent"
          className={`rounded-lg bg-amber-600 hover:bg-amber-500 font-medium ${size}`}
        >
          Send back
        </button>
      )}
      <button
        onClick={() => {
          if (window.confirm('Discard all changes from this card?')) act('discard');
        }}
        className={`rounded-lg bg-zinc-700 hover:bg-zinc-600 font-medium ${size}`}
      >
        Discard
      </button>
    </>
  );
}

function Timing({ card, typicalMs }: { card: Card; typicalMs: number | null }) {
  const running = card.status === 'running';
  const now = useNow(running);
  if (running && card.started_at) {
    return (
      <span className="text-xs text-zinc-400 tabular-nums">
        ⏱ {fmtDur(now - card.started_at)}
        {typicalMs != null && <span className="text-zinc-600"> · usually ~{fmtDur(typicalMs)}</span>}
      </span>
    );
  }
  if (card.started_at && card.finished_at) {
    return <span className="text-xs text-zinc-500 tabular-nums">took {fmtDur(card.finished_at - card.started_at)}</span>;
  }
  return null;
}

function SessionView({
  card,
  events,
  permissions,
  onBack,
  typicalMs,
  models,
  accounts,
}: {
  card: Card;
  events: EventRow[];
  permissions: PermissionRequest[];
  onBack: () => void;
  typicalMs: number | null;
  models: ModelOption[];
  accounts: Account[];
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

  const checkpoints = useMemo(
    () =>
      events
        .filter((e) => e.type === 'checkpoint')
        .map((e) => ({ ...(JSON.parse(e.payload) as { sha: string; label: string }), at: e.created_at })),
    [events]
  );

  return (
    <div className="h-full flex flex-col">
      <header className="px-6 py-4 border-b border-zinc-800 flex items-center justify-between gap-4">
        <div className="min-w-0 flex items-center gap-3">
          <button onClick={onBack} className="text-zinc-500 hover:text-zinc-200 text-sm shrink-0">
            ← Board
          </button>
          <div className="min-w-0">
            <h2 className="font-semibold truncate">{card.title}</h2>
            <p className="text-xs text-zinc-500 truncate">{card.prompt}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {card.status === 'review' && <ReviewActions card={card} />}
          <Timing card={card} typicalMs={typicalMs} />
          <ModelPicker card={card} models={models} accounts={accounts} />
          {card.cost_usd != null && (
            <span className="text-xs text-zinc-500">${card.cost_usd.toFixed(4)}</span>
          )}
          <span className={`text-xs px-2 py-1 rounded-full ${STATUS_STYLES[card.status]}`}>
            {card.status}
          </span>
          <DeleteButton card={card} />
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
        {card.summary && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 text-sm whitespace-pre-wrap leading-relaxed">
            {card.summary}
          </div>
        )}
        {diff != null && diff !== '' && <DiffView diff={diff} />}
      </div>

      {(card.status === 'review' || card.status === 'failed') && <ReplyBox card={card} />}

      {checkpoints.length > 0 && (
        <footer className="border-t border-zinc-800 px-6 py-3">
          <div className="flex items-center gap-2 overflow-x-auto">
            <span className="text-xs text-zinc-500 shrink-0">Timeline:</span>
            {checkpoints.map((cp, i) => (
              <button
                key={cp.sha}
                title={`${cp.label} · ${cp.sha.slice(0, 8)}`}
                disabled={card.status === 'running'}
                onClick={() => {
                  if (window.confirm(`Restore worktree to ${cp.label} (${cp.sha.slice(0, 8)})?`)) {
                    api(`/api/cards/${card.id}/restore`, {
                      method: 'POST',
                      body: JSON.stringify({ sha: cp.sha }),
                    }).catch((err) => alert(err.message));
                  }
                }}
                className={`shrink-0 text-xs px-2 py-1 rounded-full border font-mono ${
                  i === checkpoints.length - 1
                    ? 'border-blue-600 text-blue-400'
                    : 'border-zinc-700 text-zinc-400 hover:border-zinc-500'
                } disabled:opacity-40`}
              >
                {cp.label}
              </button>
            ))}
          </div>
        </footer>
      )}
    </div>
  );
}

function ReplyBox({ card }: { card: Card }) {
  const [text, setText] = useState('');
  const send = () => {
    if (!text.trim()) return;
    api(`/api/cards/${card.id}/sendback`, {
      method: 'POST',
      body: JSON.stringify({ comment: text.trim() }),
    })
      .then(() => setText(''))
      .catch((err) => alert(err.message));
  };
  return (
    <div className="border-t border-zinc-800 px-6 py-3 flex gap-2">
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send();
        }}
        rows={2}
        placeholder={
          card.kind === 'spec'
            ? 'Answer the questions… (the coach will then generate cards)'
            : 'Reply to the agent — it resumes this session…'
        }
        className="flex-1 resize-none rounded-lg bg-zinc-900 border border-zinc-800 px-3 py-2 text-sm placeholder-zinc-600 focus:outline-none focus:ring-1 focus:ring-blue-600"
      />
      <button
        onClick={send}
        disabled={!text.trim()}
        className="rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 px-4 text-sm font-medium"
      >
        Send
      </button>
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
  if (event.type === 'verify_start') {
    return <div className="text-xs text-zinc-500">⛵ vibe check running…</div>;
  }
  if (event.type === 'review_start') {
    return <div className="text-xs text-zinc-500">🔍 reviewer agent checking the diff…</div>;
  }
  if (event.type === 'agent_review') {
    return (
      <div
        className={`rounded-xl border p-4 ${
          payload.approve ? 'border-emerald-700/50 bg-emerald-950/30' : 'border-orange-700/50 bg-orange-950/30'
        }`}
      >
        <p className={`text-sm font-medium mb-2 ${payload.approve ? 'text-emerald-400' : 'text-orange-400'}`}>
          {payload.approve ? '🔍 Reviewer: approved' : '🔍 Reviewer: rejected — sending back'}
        </p>
        <pre className="text-xs text-zinc-400 whitespace-pre-wrap max-h-40 overflow-auto">{payload.notes}</pre>
      </div>
    );
  }
  if (event.type === 'conflict') {
    return (
      <div className="rounded-xl border border-amber-700/50 bg-amber-950/30 p-4">
        <p className="text-sm font-medium text-amber-400 mb-1">
          ⚔️ Merge conflict with {payload.base ?? 'the base branch'} — agent is resolving it
        </p>
        <p className="text-xs text-zinc-400">
          Newer changes landed on {payload.base ?? 'the base branch'} after this card started
          {payload.files?.length ? <> — conflicting files: {payload.files.join(', ')}</> : null}.
          The card will return to Review once the conflicts are resolved.
        </p>
      </div>
    );
  }
  if (event.type === 'auto_accept') {
    return <div className="text-xs text-emerald-400">🚀 autopilot merged this card into the base branch</div>;
  }
  if (event.type === 'chain_next') {
    return (
      <div className="text-xs text-zinc-400">
        🚀 autopilot dispatched next card: <span className="text-zinc-300">{payload.title}</span>
      </div>
    );
  }
  if (event.type === 'chain_done') {
    return <div className="text-xs text-emerald-400">🏁 autopilot chain complete</div>;
  }
  if (event.type === 'spawned_cards') {
    return (
      <div className="rounded-xl border border-blue-700/50 bg-blue-950/30 p-4">
        <p className="text-sm font-medium text-blue-300 mb-1">🎯 Spec Coach created {payload.titles.length} cards</p>
        <ul className="text-xs text-zinc-400 list-disc list-inside space-y-0.5">
          {payload.titles.map((t: string, i: number) => (
            <li key={i}>{t}</li>
          ))}
        </ul>
        <p className="text-xs text-zinc-500 mt-2">They're waiting in Backlog — drag them to Running.</p>
      </div>
    );
  }
  if (event.type === 'verify') {
    return (
      <div
        className={`rounded-xl border p-4 ${
          payload.ok ? 'border-emerald-700/50 bg-emerald-950/30' : 'border-red-700/50 bg-red-950/30'
        }`}
      >
        <p className={`text-sm font-medium mb-2 ${payload.ok ? 'text-emerald-400' : 'text-red-400'}`}>
          {payload.ok ? '✓ Vibe check passed' : '✖ Vibe check failed — sending back to agent'}
        </p>
        <pre className="text-xs text-zinc-400 whitespace-pre-wrap max-h-48 overflow-auto">{payload.report}</pre>
      </div>
    );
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
