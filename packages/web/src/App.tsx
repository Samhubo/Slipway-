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

// Status is a station along the ways. Colour comes from a CSS var so the value
// can drive both a keel line (border) and a label without Tailwind purging.
const SIGNAL: Record<CardStatus, string> = {
  backlog: 'var(--color-signal-backlog)',
  running: 'var(--color-signal-running)',
  review: 'var(--color-signal-review)',
  done: 'var(--color-signal-done)',
  failed: 'var(--color-signal-failed)',
};

// Reusable class fragments — one crisp radius, flat fills, hairline borders.
const R = 'rounded-[3px]';
const BTN = `inline-flex items-center justify-center gap-1.5 ${R} px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brass disabled:opacity-40 disabled:pointer-events-none`;
const BTN_PRIMARY = `${BTN} bg-brass text-ink hover:bg-brass-bright`;
const BTN_SECONDARY = `${BTN} border border-line bg-panel text-fg hover:border-line-strong`;
const BTN_QUIET = `${BTN} text-fg-dim hover:text-fg hover:bg-panel`;
const FIELD = `${R} bg-well border border-line px-3 py-2 text-sm text-fg placeholder-fg-faint focus:outline-none focus:border-brass`;
const SELECT_CLS = `flex-1 min-w-0 ${R} bg-well border border-line px-2 py-1 text-xs text-fg-dim focus:outline-none focus:border-brass`;
const LABEL = 'font-mono text-[10px] uppercase tracking-[0.18em] text-fg-faint';

// A small, consistent vector set replaces every emoji. currentColor throughout.
const ICONS: Record<string, React.ReactNode> = {
  waterline: (
    <>
      <path d="M2 5.5h12" />
      <path d="M2 10c2 1.6 4 1.6 6 0s4-1.6 6 0" />
    </>
  ),
  back: <path d="M9.5 3.5 5 8l4.5 4.5M5 8h7" />,
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  trash: <path d="M3 4.5h10M6.2 4.5V3h3.6v1.5M4.8 4.5l.6 8.5h5.2l.6-8.5" />,
  add: <path d="M8 3.2v9.6M3.2 8h9.6" />,
  pencil: <path d="M3 11l6.5-6.5 2 2L5 13l-2.5.5z" />,
  check: <path d="M3 8.4 6.4 12 13 4.5" />,
  play: <path d="M5 3.2v9.6L13 8z" fill="currentColor" stroke="none" />,
  stop: <rect x="4" y="4" width="8" height="8" rx="0.5" fill="currentColor" stroke="none" />,
};

function Icon({ name, className = '' }: { name: keyof typeof ICONS | string; className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="1em"
      height="1em"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {ICONS[name]}
    </svg>
  );
}

/** Uppercase mono station label with a small signal swatch — no pill, no emoji. */
function StatusTag({ status, className = '' }: { status: CardStatus; className?: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.16em] ${className}`}
      style={{ color: SIGNAL[status] }}
    >
      <span
        className={`h-[7px] w-[7px] shrink-0 ${status === 'running' ? 'underway' : ''}`}
        style={{ background: SIGNAL[status] }}
      />
      {status}
    </span>
  );
}

/** Small mono tag for card traits (spec / auto) — encodes a real property. */
function Tag({ children }: { children: React.ReactNode }) {
  return (
    <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-fg-faint border border-line px-1 py-px rounded-[2px]">
      {children}
    </span>
  );
}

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
            notify('Ready for review', msg.data.title);
          } else if (prev === 'running' && msg.data.status === 'failed') {
            notify('Card failed', msg.data.title);
          }
          setCards((prev) => {
            const rest = prev.filter((c) => c.id !== msg.data.id);
            return [msg.data, ...rest].sort((a, b) => b.created_at - a.created_at);
          });
        } else if (msg.type === 'permission_request') {
          notify('Agent is waiting for permission', `${msg.data.toolName} — click to review`);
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

  const selectCard = useCallback((id: string) => {
    setSelectedId(id);
    api<EventRow[]>(`/api/cards/${id}/events`).then((rows) =>
      setEvents((prev) => ({ ...prev, [id]: rows }))
    );
  }, []);

  const selected = cards.find((c) => c.id === selectedId) ?? null;

  return (
    <div className="flex h-screen font-sans">
      <aside className="w-80 shrink-0 border-r border-line flex flex-col bg-ink">
        <header className="px-4 py-3.5 border-b border-line">
          <div className="flex items-center justify-between gap-2">
            <h1 className="flex items-baseline gap-2 min-w-0">
              <Icon name="waterline" className="text-brass text-[18px] translate-y-0.5 shrink-0" />
              <span className="font-display font-bold text-[15px] tracking-[0.22em] text-fg">SLIPWAY</span>
              {projectName && (
                <span className="font-mono text-[11px] text-fg-faint truncate">/ {projectName}</span>
              )}
            </h1>
            <RunAppButton />
          </div>
          {previewUrl && (
            <div className="flex mt-3 border border-line rounded-[3px] overflow-hidden w-max">
              <button
                onClick={() => {
                  setShowPreview(false);
                  setSelectedId(null);
                }}
                className={`font-mono text-[10px] uppercase tracking-[0.14em] px-3 py-1 ${!showPreview ? 'bg-panel text-fg' : 'text-fg-faint hover:text-fg-dim'}`}
              >
                Board
              </button>
              <button
                onClick={() => {
                  setShowPreview(true);
                  setSelectedId(null);
                }}
                className={`font-mono text-[10px] uppercase tracking-[0.14em] px-3 py-1 border-l border-line ${showPreview ? 'bg-panel text-fg' : 'text-fg-faint hover:text-fg-dim'}`}
              >
                Preview
              </button>
            </div>
          )}
        </header>
        <NewCardForm models={models} accounts={accounts} onCreated={(card) => selectCard(card.id)} />
        <div className="flex-1 overflow-y-auto py-1">
          {cards.map((card) => (
            <button
              key={card.id}
              onClick={() => selectCard(card.id)}
              className={`w-full text-left pl-3 pr-3 py-2 border-l-2 hover:bg-panel/60 transition-colors ${
                selectedId === card.id ? 'bg-panel' : 'bg-transparent'
              }`}
              style={{ borderLeftColor: SIGNAL[card.status] }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-sm text-fg">{card.title}</span>
              </div>
              <div className="mt-1">
                <StatusTag status={card.status} />
              </div>
            </button>
          ))}
          {cards.length === 0 && (
            <p className="text-fg-faint text-sm px-3 pt-4 leading-relaxed">
              No work orders yet. Describe a task above to lay the first hull.
            </p>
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
        className={`${BTN_SECONDARY} px-2.5 py-1 text-xs shrink-0`}
      >
        <Icon name="play" className="text-brass text-[10px]" />
        Run
      </button>
      {open && (
        <div className="absolute right-0 top-9 z-20 w-80 rounded-[3px] border border-line-strong bg-panel p-3 space-y-2">
          <p className={LABEL}>How to start this program</p>
          {info?.command ? (
            <>
              <code className="block font-mono text-xs bg-well border border-line rounded-[3px] px-2 py-1.5 text-brass whitespace-pre-wrap break-all">
                cd {info.cwd}
                {'\n'}
                {info.command}
              </code>
              <p className="text-[11px] text-fg-faint">{info.note}</p>
              <div className="flex gap-1.5 pt-1">
                <button onClick={launch} className={`${BTN_PRIMARY} flex-1 px-2 py-1.5 text-xs`}>
                  Open in terminal
                </button>
                <button onClick={copy} className={`${BTN_SECONDARY} px-2 py-1.5 text-xs`}>
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
            </>
          ) : (
            <p className="text-xs text-fg-faint">{info?.note ?? 'Detecting…'}</p>
          )}
          {launchMsg && <p className="text-[11px] text-fg-dim whitespace-pre-wrap">{launchMsg}</p>}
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
        className="inline-flex items-center gap-1.5 font-mono text-[11px] text-fg-dim hover:text-fg border border-line hover:border-line-strong rounded-[3px] px-2 py-1 disabled:opacity-40 disabled:cursor-default"
      >
        {label}
        <Icon name="pencil" className="text-fg-faint" />
      </button>
    );
  }
  return (
    <div className="flex items-center gap-1">
      <select value={card.model ?? ''} onChange={(e) => patch({ model: e.target.value })} className={SELECT_CLS} title="Model">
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
            <option key={a.name} value={a.name}>
              {a.name}
            </option>
          ))}
        </select>
      )}
      <button
        onClick={() => setOpen(false)}
        className="text-fg-dim hover:text-fg px-1"
        title="Changing the model starts a fresh run on the new model (keeps the files already written). Then click Run."
      >
        <Icon name="check" />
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
    <div className="p-3 border-b border-line space-y-2.5">
      <p className={LABEL}>New work order</p>
      <textarea
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
        }}
        placeholder="Describe a task for the agent…"
        rows={3}
        className={`${FIELD} w-full resize-none`}
      />
      <div className="flex gap-1.5">
        <select value={mode} onChange={(e) => setMode(e.target.value)} className={SELECT_CLS} title="Permission mode">
          {MODES.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <select value={model} onChange={(e) => setModel(e.target.value)} className={SELECT_CLS} title={selectedInfo?.description || 'Model'}>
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
          className={`${FIELD} w-full py-1.5 text-xs font-mono`}
        />
      )}
      <label className="flex items-start gap-2 text-xs text-fg-dim cursor-pointer select-none leading-snug">
        <input type="checkbox" checked={refine} onChange={(e) => setRefine(e.target.checked)} className="accent-brass mt-0.5" />
        <span>
          <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-fg">Spec</span> — clarify first, then generate a batch of small cards
        </span>
      </label>
      <label className="flex items-start gap-2 text-xs text-fg-dim cursor-pointer select-none leading-snug">
        <input type="checkbox" checked={autopilot} onChange={(e) => setAutopilot(e.target.checked)} className="accent-brass mt-0.5" />
        <span>
          <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-fg">Autopilot</span> — reviewer gates each card; approved work merges itself
        </span>
      </label>
      <button onClick={submit} disabled={!prompt.trim() || busy} className={`${BTN_PRIMARY} w-full`}>
        {refine ? 'Start spec session' : 'Create card'}
      </button>
    </div>
  );
}

function UsageBar({ label, percent, resetsAt }: { label: string; percent: number; resetsAt: string | null }) {
  const color = percent >= 90 ? 'var(--color-signal-failed)' : percent >= 70 ? 'var(--color-signal-review)' : 'var(--color-signal-done)';
  const resetIn = resetsAt ? fmtDur(new Date(resetsAt).getTime() - Date.now()) : null;
  return (
    <div title={resetIn ? `resets in ${resetIn}` : undefined}>
      <div className="flex justify-between font-mono text-[10px] text-fg-faint mb-1">
        <span className="truncate">{label}</span>
        <span className="tabular-nums">{Math.round(percent)}%</span>
      </div>
      <div className="h-[3px] bg-well overflow-hidden">
        <div className="h-full" style={{ width: `${Math.min(100, percent)}%`, background: color }} />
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
    <div className="px-4 py-3 border-t border-line space-y-3 max-h-72 overflow-y-auto">
      <div className="flex items-center justify-between">
        <p className={LABEL}>Quota</p>
        <button onClick={() => setAdding(!adding)} className="inline-flex items-center gap-1 text-[11px] text-brass hover:text-brass-bright">
          {adding ? 'cancel' : (
            <>
              <Icon name="add" /> account
            </>
          )}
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
            className={`${FIELD} flex-1 min-w-0 py-1 text-xs`}
          />
          <button onClick={addAccount} disabled={!newName.trim()} className={`${BTN_PRIMARY} px-2.5 py-1 text-xs`}>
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
              <span className="text-fg font-medium">
                {account.name}
                {account.usage?.subscription && <span className="text-fg-faint font-mono"> · {account.usage.subscription}</span>}
              </span>
              <span className="flex items-center gap-1.5">
                {!account.loggedIn && <span className="text-signal-review font-mono text-[10px] uppercase tracking-wide">not logged in</span>}
                {account.name !== 'default' && (
                  <button
                    onClick={() => {
                      if (window.confirm(`Remove account "${account.name}" (logs it out of Slipway)?`)) {
                        api(`/api/accounts/${account.name}`, { method: 'DELETE' }).then(onChanged);
                      }
                    }}
                    className="text-fg-faint hover:text-signal-failed"
                    title="Remove account"
                  >
                    <Icon name="close" />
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
        <div className="border-l-2 border-l-brass bg-panel p-2.5 space-y-1.5">
          <p className="text-[11px] text-fg-dim leading-relaxed">
            A terminal should have opened for <b className="text-fg">{pending.name}</b>. Finish the login there — this panel updates
            automatically. If no terminal appeared, run:
          </p>
          <code className="block font-mono text-[10px] text-brass break-all select-all">{pending.command}</code>
        </div>
      )}
    </div>
  );
}

const COLUMNS: { title: string; hint: string; statuses: CardStatus[] }[] = [
  { title: 'Backlog', hint: 'on the ways', statuses: ['backlog', 'failed'] },
  { title: 'Running', hint: 'underway', statuses: ['running'] },
  { title: 'Review', hint: 'inspection', statuses: ['review'] },
  { title: 'Done', hint: 'launched', statuses: ['done'] },
];

function Board({ cards, onSelect }: { cards: Card[]; onSelect: (id: string) => void }) {
  const [dropCol, setDropCol] = useState<string | null>(null);
  return (
    <div className="h-full grid grid-cols-4 gap-px bg-line overflow-hidden">
      {COLUMNS.map((col, i) => {
        const isRunning = col.title === 'Running';
        return (
          <div
            key={col.title}
            className={`bg-ink flex flex-col min-h-0 ${isRunning && dropCol === col.title ? 'ring-1 ring-inset ring-brass' : ''}`}
            onDragOver={(e) => {
              if (isRunning) {
                e.preventDefault();
                setDropCol(col.title);
              }
            }}
            onDragLeave={() => isRunning && setDropCol(null)}
            onDrop={(e) => {
              setDropCol(null);
              if (!isRunning) return;
              const id = e.dataTransfer.getData('text/slipway-card');
              if (id) api(`/api/cards/${id}/start`, { method: 'POST' }).catch((err) => alert(err.message));
            }}
          >
            <div className="px-3 py-2.5 border-b border-line flex items-baseline justify-between gap-2">
              <h3 className="font-display font-semibold text-xs uppercase tracking-[0.18em] text-fg">
                <span className="text-fg-faint font-mono font-normal mr-1.5">{i + 1}</span>
                {col.title}
              </h3>
              <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-fg-faint">
                {isRunning ? 'drop to dispatch' : col.hint}
              </span>
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-2">
              {cards
                .filter((c) => col.statuses.includes(c.status))
                .map((card) => (
                  <BoardCard key={card.id} card={card} onSelect={onSelect} />
                ))}
            </div>
          </div>
        );
      })}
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
      style={{ borderLeftColor: SIGNAL[card.status] }}
      className={`bg-panel border border-line border-l-2 rounded-[3px] p-3 cursor-pointer hover:border-line-strong transition-colors ${
        draggable ? 'cursor-grab' : ''
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="text-sm leading-snug text-fg">
          <span className="inline-flex gap-1 mr-1.5 align-[1px]">
            {card.kind === 'spec' && <Tag>spec</Tag>}
            {card.auto === 1 && <Tag>auto</Tag>}
          </span>
          {card.title}
        </span>
        <DeleteButton card={card} compact />
      </div>
      <div className="flex items-center gap-2.5 mt-2 font-mono text-[10px] text-fg-faint">
        <StatusTag status={card.status} />
        {card.status === 'running' && <Timing card={card} typicalMs={null} />}
        {card.cost_usd != null && <span className="tabular-nums">${card.cost_usd.toFixed(4)}</span>}
        {(card.model || card.effort) && <span>{[card.model, card.effort].filter(Boolean).join('·')}</span>}
      </div>
      {card.status === 'review' && (
        <div className="flex gap-1.5 mt-2.5" onClick={(e) => e.stopPropagation()}>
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
      <button onClick={del} title="Delete card" className="text-fg-faint hover:text-signal-failed shrink-0 text-xs">
        <Icon name="close" />
      </button>
    );
  }
  return (
    <button onClick={del} className={`${BTN_SECONDARY} hover:border-signal-failed hover:text-signal-failed`} title="Delete card">
      <Icon name="trash" />
    </button>
  );
}

function ReviewActions({ card, compact, onSendBack }: { card: Card; compact?: boolean; onSendBack?: () => void }) {
  const size = compact ? 'px-2 py-1 text-xs' : 'px-3 py-1.5 text-sm';
  const act = (path: string, body?: unknown) =>
    api(`/api/cards/${card.id}/${path}`, {
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined,
    }).catch((err) => alert(err.message));
  return (
    <>
      <button onClick={() => act('accept')} className={`${BTN_PRIMARY} ${size}`}>
        Accept
      </button>
      {onSendBack && (
        <button onClick={onSendBack} title="Open the card and reply to the agent" className={`${BTN_SECONDARY} ${size}`}>
          Send back
        </button>
      )}
      <button
        onClick={() => {
          if (window.confirm('Discard all changes from this card?')) act('discard');
        }}
        className={`${BTN_QUIET} ${size}`}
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
      <span className="font-mono text-xs text-fg-dim tabular-nums">
        {fmtDur(now - card.started_at)}
        {typicalMs != null && <span className="text-fg-faint"> · usually ~{fmtDur(typicalMs)}</span>}
      </span>
    );
  }
  if (card.started_at && card.finished_at) {
    return <span className="font-mono text-xs text-fg-faint tabular-nums">took {fmtDur(card.finished_at - card.started_at)}</span>;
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
      <header className="px-6 py-4 border-b border-line flex items-center justify-between gap-4">
        <div className="min-w-0 flex items-center gap-3">
          <button onClick={onBack} className={`${BTN_QUIET} px-2 py-1 text-xs shrink-0`}>
            <Icon name="back" /> Board
          </button>
          <div className="min-w-0 border-l border-line pl-3">
            <h2 className="font-display font-semibold truncate text-fg">{card.title}</h2>
            <p className="text-xs text-fg-faint truncate">{card.prompt}</p>
          </div>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          {card.status === 'review' && <ReviewActions card={card} />}
          <Timing card={card} typicalMs={typicalMs} />
          <ModelPicker card={card} models={models} accounts={accounts} />
          {card.cost_usd != null && <span className="font-mono text-xs text-fg-faint tabular-nums">${card.cost_usd.toFixed(4)}</span>}
          <StatusTag status={card.status} />
          <DeleteButton card={card} />
          {card.status === 'backlog' || card.status === 'failed' ? (
            <button onClick={() => api(`/api/cards/${card.id}/start`, { method: 'POST' })} className={BTN_PRIMARY}>
              <Icon name="play" className="text-[10px]" /> Run
            </button>
          ) : card.status === 'running' ? (
            <button
              onClick={() => api(`/api/cards/${card.id}/stop`, { method: 'POST' })}
              className={`${BTN_SECONDARY} border-signal-failed/60 text-signal-failed hover:border-signal-failed`}
            >
              <Icon name="stop" className="text-[10px]" /> Stop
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
          <div className="border border-line border-l-2 border-l-brass bg-panel rounded-[3px] p-4 text-sm whitespace-pre-wrap leading-relaxed text-fg-dim">
            {card.summary}
          </div>
        )}
        {diff != null && diff !== '' && <DiffView diff={diff} />}
      </div>

      {(card.status === 'review' || card.status === 'failed') && <ReplyBox card={card} />}

      {checkpoints.length > 0 && (
        <footer className="border-t border-line px-6 py-3">
          <div className="flex items-center gap-2 overflow-x-auto">
            <span className={`${LABEL} shrink-0`}>Timeline</span>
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
                className={`shrink-0 font-mono text-[11px] px-2 py-1 rounded-[3px] border transition-colors disabled:opacity-40 ${
                  i === checkpoints.length - 1
                    ? 'border-brass text-brass'
                    : 'border-line text-fg-faint hover:border-line-strong hover:text-fg-dim'
                }`}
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
    <div className="border-t border-line px-6 py-3 flex gap-2">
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
        className={`${FIELD} flex-1 resize-none`}
      />
      <button onClick={send} disabled={!text.trim()} className={`${BTN_PRIMARY} px-4`}>
        Send
      </button>
    </div>
  );
}

function PermissionBanner({ req }: { req: PermissionRequest }) {
  const answer = (behavior: 'allow' | 'deny') =>
    api(`/api/permissions/${req.id}`, { method: 'POST', body: JSON.stringify({ behavior }) });
  return (
    <div className="border border-line border-l-2 border-l-signal-review bg-panel rounded-[3px] p-4">
      <p className="text-sm font-medium text-fg mb-1">
        Agent wants to use <code className="font-mono text-signal-review">{req.toolName}</code>
      </p>
      <pre className="font-mono text-xs text-fg-dim max-h-40 overflow-auto whitespace-pre-wrap mb-3">
        {JSON.stringify(req.input, null, 2)}
      </pre>
      <div className="flex gap-2">
        <button onClick={() => answer('allow')} className={BTN_PRIMARY}>
          Allow
        </button>
        <button onClick={() => answer('deny')} className={BTN_QUIET}>
          Deny
        </button>
      </div>
    </div>
  );
}

/** Event notice with a keel-line accent in the given signal colour. */
function Notice({ color, title, children }: { color: string; title: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="border border-line rounded-[3px] p-4 bg-panel" style={{ borderLeftColor: color, borderLeftWidth: 2 }}>
      <p className="text-sm font-medium mb-1" style={{ color }}>
        {title}
      </p>
      {children}
    </div>
  );
}

function EventItem({ event }: { event: EventRow }) {
  const payload = useMemo(() => JSON.parse(event.payload), [event.payload]);
  const C = {
    live: 'var(--color-signal-running)',
    hold: 'var(--color-signal-review)',
    clear: 'var(--color-signal-done)',
    fault: 'var(--color-signal-failed)',
  };

  if (event.type === 'error') {
    return <div className="font-mono text-sm text-signal-failed">{payload.message}</div>;
  }
  if (event.type === 'verify_start') {
    return <div className={`${LABEL} text-fg-dim`}>Vibe check running…</div>;
  }
  if (event.type === 'review_start') {
    return <div className={`${LABEL} text-fg-dim`}>Reviewer checking the diff…</div>;
  }
  if (event.type === 'agent_review') {
    return (
      <Notice color={payload.approve ? C.clear : C.hold} title={payload.approve ? 'Reviewer — approved' : 'Reviewer — rejected, sending back'}>
        <pre className="font-mono text-xs text-fg-dim whitespace-pre-wrap max-h-40 overflow-auto">{payload.notes}</pre>
      </Notice>
    );
  }
  if (event.type === 'conflict') {
    return (
      <Notice color={C.hold} title={`Merge conflict with ${payload.base ?? 'the base branch'} — agent is resolving it`}>
        <p className="text-xs text-fg-dim leading-relaxed">
          Newer changes landed on {payload.base ?? 'the base branch'} after this card started
          {payload.files?.length ? <> — conflicting files: {payload.files.join(', ')}</> : null}. The card returns to Review once resolved.
        </p>
      </Notice>
    );
  }
  if (event.type === 'auto_accept') {
    return <div className="font-mono text-xs text-signal-done uppercase tracking-[0.12em]">Autopilot launched this card into the base branch</div>;
  }
  if (event.type === 'chain_next') {
    return (
      <div className="font-mono text-xs text-fg-dim">
        Autopilot dispatched next card: <span className="text-fg">{payload.title}</span>
      </div>
    );
  }
  if (event.type === 'chain_done') {
    return <div className="font-mono text-xs text-signal-done uppercase tracking-[0.12em]">Autopilot chain complete</div>;
  }
  if (event.type === 'spawned_cards') {
    return (
      <Notice color={C.live} title={`Spec created ${payload.titles.length} cards`}>
        <ul className="text-xs text-fg-dim space-y-0.5 mt-1">
          {payload.titles.map((t: string, i: number) => (
            <li key={i} className="flex gap-2">
              <span className="font-mono text-fg-faint">{String(i + 1).padStart(2, '0')}</span>
              {t}
            </li>
          ))}
        </ul>
        <p className="text-xs text-fg-faint mt-2">Waiting in Backlog — drag them to Running.</p>
      </Notice>
    );
  }
  if (event.type === 'verify') {
    return (
      <Notice color={payload.ok ? C.clear : C.fault} title={payload.ok ? 'Vibe check passed' : 'Vibe check failed — sending back to agent'}>
        <pre className="font-mono text-xs text-fg-dim whitespace-pre-wrap max-h-48 overflow-auto">{payload.report}</pre>
      </Notice>
    );
  }
  if (event.type !== 'sdk') return null;

  const msg = payload;
  if (msg.type === 'system' && msg.subtype === 'init') {
    return (
      <div className="font-mono text-[11px] text-fg-faint">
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
            <p key={i} className="text-sm whitespace-pre-wrap leading-relaxed text-fg">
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
      <div className="font-mono text-[11px] text-fg-faint border-t border-line pt-2">
        {msg.subtype === 'success' ? 'finished' : msg.subtype} · {msg.num_turns} turns · {(msg.duration_ms / 1000).toFixed(1)}s
        {msg.total_cost_usd != null && <> · ${msg.total_cost_usd.toFixed(4)}</>}
      </div>
    );
  }
  return null;
}

function ToolChip({ name, input }: { name: string; input: Record<string, unknown> }) {
  const [open, setOpen] = useState(false);
  const summary = (input?.command as string) ?? (input?.file_path as string) ?? (input?.pattern as string) ?? '';
  return (
    <div className="bg-well border border-line rounded-[3px]">
      <button onClick={() => setOpen(!open)} className="w-full text-left px-3 py-1.5 text-xs font-mono text-fg-dim truncate">
        <span className="text-brass">{name}</span> {summary}
      </button>
      {open && (
        <pre className="px-3 pb-2 text-xs text-fg-faint max-h-48 overflow-auto whitespace-pre-wrap font-mono">
          {JSON.stringify(input, null, 2)}
        </pre>
      )}
    </div>
  );
}

function DiffView({ diff }: { diff: string }) {
  return (
    <div className="border border-line rounded-[3px] overflow-hidden">
      <div className={`px-3 py-2 bg-well border-b border-line ${LABEL} text-fg-dim`}>Changes</div>
      <pre className="text-xs overflow-auto max-h-[50vh] p-3 font-mono leading-relaxed bg-well">
        {diff.split('\n').map((line, i) => (
          <div
            key={i}
            className={
              line.startsWith('+') && !line.startsWith('+++')
                ? 'text-signal-done'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'text-signal-failed'
                  : line.startsWith('@@') || line.startsWith('diff ')
                    ? 'text-brass'
                    : 'text-fg-dim'
            }
          >
            {line || ' '}
          </div>
        ))}
      </pre>
    </div>
  );
}
