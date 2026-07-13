import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { Account, Card, CardStatus, EventRow, Memory, MemoryGraph, ModelOption, PermissionRequest, WsMessage } from './types';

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
  board: <path d="M3 3h4v10H3zM9 3h4v6H9z" />,
  swarm: (
    <>
      <circle cx="8" cy="8" r="1.6" />
      <circle cx="8" cy="2.6" r="1.2" />
      <circle cx="13" cy="11" r="1.2" />
      <circle cx="3" cy="11" r="1.2" />
      <path d="M8 6.4V3.8M9.3 8.9l2.6 1.4M6.7 8.9l-2.6 1.4" />
    </>
  ),
  terminal: <path d="M2.5 2.5h11v11h-11zM4.5 6l2 2-2 2M8.5 10.5h3" />,
  voice: <path d="M8 2.5v11M4.5 5.5v5M11.5 5.5v5M2 7.5v1M14 7.5v1" />,
  memory: <path d="M8 2.5 14 5.5 8 8.5 2 5.5zM2 8.5l6 3 6-3M2 11l6 3 6-3" />,
  home: <path d="M2.5 7.5 8 3l5.5 4.5M4 6.7V13h8V6.7" />,
  send: <path d="M2.5 8h9M8 4.5 11.5 8 8 11.5" />,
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

type Surface = 'launcher' | 'board' | 'swarm' | 'terminals' | 'bridge' | 'memory';

export default function App() {
  const [surface, setSurface] = useState<Surface>(
    () => (localStorage.getItem('slipway.surface') as Surface) || 'launcher'
  );
  useEffect(() => {
    localStorage.setItem('slipway.surface', surface);
  }, [surface]);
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

  if (surface === 'launcher') {
    return <Launcher projectName={projectName} onPick={setSurface} />;
  }
  if (surface === 'swarm') {
    return (
      <SwarmSurface
        cards={cards}
        events={events}
        permissions={permissions}
        models={models}
        accounts={accounts}
        selectCard={selectCard}
        typicalMs={typicalDuration(cards)}
        onHome={() => setSurface('launcher')}
      />
    );
  }
  if (surface === 'terminals') {
    return <TerminalGrid onHome={() => setSurface('launcher')} />;
  }
  if (surface === 'bridge') {
    return (
      <BridgeVoice
        models={models}
        accounts={accounts}
        onHome={() => setSurface('launcher')}
        onGoToSwarm={() => setSurface('swarm')}
      />
    );
  }
  if (surface === 'memory') {
    return <MemorySurface onHome={() => setSurface('launcher')} />;
  }

  return (
    <div className="flex h-screen font-sans">
      <aside className="w-80 shrink-0 border-r border-line flex flex-col bg-ink">
        <header className="px-4 py-3.5 border-b border-line">
          <div className="flex items-center justify-between gap-2">
            <h1 className="flex items-baseline gap-2 min-w-0">
              <button
                onClick={() => setSurface('launcher')}
                title="Home"
                className="flex items-baseline gap-2 min-w-0 hover:opacity-80"
              >
                <Icon name="waterline" className="text-brass text-[18px] translate-y-0.5 shrink-0" />
                <span className="font-display font-bold text-[15px] tracking-[0.22em] text-fg">SLIPWAY</span>
              </button>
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
    const swarm = payload.swarm;
    return (
      <Notice
        color={C.live}
        title={swarm ? `Coordinator assembled a crew of ${payload.titles.length}` : `Spec created ${payload.titles.length} cards`}
      >
        <ul className="text-xs text-fg-dim space-y-0.5 mt-1">
          {payload.titles.map((t: string, i: number) => (
            <li key={i} className="flex gap-2">
              <span className="font-mono text-fg-faint">{String(i + 1).padStart(2, '0')}</span>
              {t}
            </li>
          ))}
        </ul>
        <p className="text-xs text-fg-faint mt-2">
          {swarm ? 'Dispatching in parallel — open the Swarm board to watch.' : 'Waiting in Backlog — drag them to Running.'}
        </p>
      </Notice>
    );
  }
  if (event.type === 'swarm_dispatch') {
    return (
      <div className="font-mono text-xs text-fg-dim">
        Wave {payload.wave} · dispatched <span className="text-fg">{payload.title}</span>
        {payload.role && <span className="text-fg-faint"> ({payload.role})</span>}
      </div>
    );
  }
  if (event.type === 'swarm_done') {
    return <div className="font-mono text-xs text-signal-done uppercase tracking-[0.12em]">Swarm complete — all crew settled</div>;
  }
  if (event.type === 'memory_saved') {
    return (
      <div className="font-mono text-xs text-fg-dim">
        Saved to memory: <span className="text-brass">{payload.title}</span>
        <span className="text-fg-faint"> ({payload.category})</span>
      </div>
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

// ─────────────────────────────────────────────────────────────────────────────
// Home launcher — "choose how you want to work". Full-bleed entry surface.
// ─────────────────────────────────────────────────────────────────────────────

const LAUNCH_MODES: {
  surface: Surface;
  icon: string;
  name: string;
  tag: string;
  desc: string;
  key: string;
  disabled?: boolean;
}[] = [
  { surface: 'board', icon: 'board', name: 'Board', tag: 'The ways', desc: 'Cards are agent tasks. Drag one to Running to dispatch.', key: '1' },
  { surface: 'swarm', icon: 'swarm', name: 'Swarm', tag: 'A fleet', desc: 'One brief becomes a whole roster, working in parallel.', key: '2' },
  { surface: 'terminals', icon: 'terminal', name: 'Terminals', tag: 'A grid', desc: 'Command a grid of CLI agents side by side.', key: '3' },
  { surface: 'bridge', icon: 'voice', name: 'Bridge', tag: 'By voice', desc: 'Talk. Your whole fleet listens and acts.', key: '4' },
  { surface: 'memory', icon: 'memory', name: 'Memory', tag: 'A graph', desc: 'A living knowledge graph agents read and grow.', key: '5' },
];

function Launcher({ projectName, onPick }: { projectName: string; onPick: (s: Surface) => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mode = LAUNCH_MODES.find((m) => m.key === e.key && !m.disabled);
      if (mode && !e.metaKey && !e.ctrlKey) onPick(mode.surface);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onPick]);

  return (
    <div className="h-screen flex flex-col bg-ink font-sans">
      <header className="px-6 py-3.5 border-b border-line flex items-center gap-2">
        <Icon name="waterline" className="text-brass text-[18px] translate-y-0.5" />
        <span className="font-display font-bold text-[15px] tracking-[0.22em] text-fg">SLIPWAY</span>
        {projectName && <span className="font-mono text-[11px] text-fg-faint">/ {projectName}</span>}
      </header>
      <div className="flex-1 flex flex-col items-center justify-center px-6">
        <p className={`${LABEL} mb-3`}>Lay the keel</p>
        <h2 className="font-display font-bold text-4xl tracking-tight text-fg mb-1">Build the future.</h2>
        <p className="text-fg-dim text-sm mb-10">Choose how you want to work.</p>
        <div className="w-full max-w-2xl space-y-2">
          {LAUNCH_MODES.map((m, i) => (
            <button
              key={m.surface}
              disabled={m.disabled}
              onClick={() => onPick(m.surface)}
              style={{ borderLeftColor: m.disabled ? 'var(--color-line)' : 'var(--color-brass)' }}
              className="group w-full text-left flex items-center gap-4 bg-panel border border-line border-l-2 rounded-[3px] px-4 py-3.5 hover:border-line-strong transition-colors disabled:opacity-40"
            >
              <span className="text-brass text-[20px] shrink-0">
                <Icon name={m.icon} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className="font-display font-semibold text-fg">{m.name}</span>
                  <span className="font-mono text-[9px] uppercase tracking-[0.16em] text-fg-faint">{m.tag}</span>
                </span>
                <span className="block text-xs text-fg-dim mt-0.5">{m.desc}</span>
              </span>
              <span className="font-mono text-[10px] text-fg-faint border border-line rounded-[2px] px-1.5 py-0.5 shrink-0 group-hover:border-line-strong">
                {m.disabled ? 'soon' : m.key}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Swarm — mission wizard, radial roster board, and directives.
// ─────────────────────────────────────────────────────────────────────────────

const ROLE_ORDER: Record<string, number> = { coordinator: 0, scout: 1, builder: 2, reviewer: 3 };

/** Roll a swarm's roster up into a single status for the header ticker. */
function swarmStatus(roster: Card[]): CardStatus {
  if (roster.some((c) => c.status === 'running')) return 'running';
  if (roster.some((c) => c.status === 'backlog')) return 'backlog';
  if (roster.some((c) => c.status === 'failed')) return 'failed';
  if (roster.some((c) => c.status === 'review')) return 'review';
  if (roster.length && roster.every((c) => c.status === 'done')) return 'done';
  return 'backlog';
}

interface SwarmProps {
  cards: Card[];
  events: Record<string, EventRow[]>;
  permissions: PermissionRequest[];
  models: ModelOption[];
  accounts: Account[];
  selectCard: (id: string) => void;
  typicalMs: number | null;
  onHome: () => void;
}

function SwarmSurface(props: SwarmProps) {
  const { cards, events, permissions, models, accounts, selectCard, typicalMs, onHome } = props;
  const coordinators = useMemo(
    () => cards.filter((c) => c.kind === 'swarm').sort((a, b) => b.created_at - a.created_at),
    [cards]
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [nodeId, setNodeId] = useState<string | null>(null);
  const [wizard, setWizard] = useState(false);

  // Default to the most recent swarm; keep the selection valid as cards change.
  const activeId = selectedId && coordinators.some((c) => c.id === selectedId) ? selectedId : coordinators[0]?.id ?? null;
  const coordinator = coordinators.find((c) => c.id === activeId) ?? null;
  const roster = useMemo(
    () => cards.filter((c) => c.parent_id === activeId).sort((a, b) => (a.chain_order ?? 0) - (b.chain_order ?? 0)),
    [cards, activeId]
  );

  const openNode = (id: string) => {
    selectCard(id);
    setNodeId(id);
  };
  const nodeCard = nodeId ? cards.find((c) => c.id === nodeId) ?? null : null;

  return (
    <div className="h-screen flex flex-col bg-ink font-sans">
      <header className="px-6 py-3.5 border-b border-line flex items-center gap-4">
        <button onClick={onHome} title="Home" className="flex items-center gap-2 hover:opacity-80 shrink-0">
          <Icon name="waterline" className="text-brass text-[18px] translate-y-0.5" />
          <span className="font-display font-bold text-[15px] tracking-[0.22em] text-fg">SLIPWAY</span>
        </button>
        <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-fg-faint border-l border-line pl-4">Swarm</span>
        {coordinators.length > 1 && (
          <select
            value={activeId ?? ''}
            onChange={(e) => {
              setSelectedId(e.target.value);
              setNodeId(null);
            }}
            className={`${SELECT_CLS} max-w-xs`}
          >
            {coordinators.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
        )}
        {coordinator && (
          <div className="flex items-center gap-3 min-w-0">
            <span className="font-display font-semibold text-fg truncate">{coordinator.title}</span>
            <StatusTag status={swarmStatus([coordinator, ...roster])} />
          </div>
        )}
        <div className="ml-auto flex items-center gap-2 shrink-0">
          <button onClick={() => setWizard(true)} className={BTN_PRIMARY}>
            <Icon name="add" /> New swarm
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 relative">
        {!coordinator ? (
          <div className="h-full flex flex-col items-center justify-center gap-4 text-center px-6">
            <span className="text-fg-faint text-[40px]">
              <Icon name="swarm" />
            </span>
            <div>
              <p className="font-display font-semibold text-fg text-lg">No swarms yet</p>
              <p className="text-sm text-fg-dim mt-1 max-w-sm">
                One brief, a whole roster. A coordinator reads the repo, splits the mission, and dispatches builders,
                scouts and a reviewer in parallel.
              </p>
            </div>
            <button onClick={() => setWizard(true)} className={BTN_PRIMARY}>
              <Icon name="add" /> Launch a swarm
            </button>
          </div>
        ) : (
          <SwarmBoard coordinator={coordinator} roster={roster} onSelectNode={openNode} typicalMs={typicalMs} />
        )}
        {coordinator && roster.length > 0 && <DirectiveBar coordinator={coordinator} roster={roster} />}
      </div>

      {nodeCard && (
        <div className="absolute inset-0 z-20 bg-ink">
          <SessionView
            card={nodeCard}
            events={events[nodeCard.id] ?? []}
            permissions={permissions.filter((p) => p.cardId === nodeCard.id)}
            onBack={() => setNodeId(null)}
            typicalMs={typicalMs}
            models={models}
            accounts={accounts}
          />
        </div>
      )}

      {wizard && (
        <MissionWizard
          models={models}
          accounts={accounts}
          onCancel={() => setWizard(false)}
          onLaunched={(card) => {
            setWizard(false);
            setSelectedId(card.id);
            setNodeId(null);
          }}
        />
      )}
    </div>
  );
}

/** Radial node graph: coordinator at the hub, roster on a ring, keel-lines from
 *  the hub to each member coloured by live status. Click a node to open it. */
function SwarmBoard({
  coordinator,
  roster,
  onSelectNode,
  typicalMs,
}: {
  coordinator: Card;
  roster: Card[];
  onSelectNode: (id: string) => void;
  typicalMs: number | null;
}) {
  const positions = useMemo(() => {
    const n = Math.max(roster.length, 1);
    const radius = n <= 4 ? 30 : 34;
    return roster.map((_, i) => {
      const angle = -Math.PI / 2 + (i / n) * Math.PI * 2;
      return { x: 50 + radius * Math.cos(angle), y: 50 + radius * Math.sin(angle) };
    });
  }, [roster]);

  return (
    <div className="absolute inset-0 overflow-hidden">
      <svg className="absolute inset-0 w-full h-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
        {positions.map((p, i) => (
          <line
            key={roster[i].id}
            x1="50"
            y1="50"
            x2={p.x}
            y2={p.y}
            stroke={SIGNAL[roster[i].status]}
            strokeWidth={roster[i].status === 'running' ? 1 : 0.6}
            strokeOpacity={roster[i].status === 'running' ? 0.7 : 0.35}
            vectorEffect="non-scaling-stroke"
            className={roster[i].status === 'running' ? 'underway' : ''}
          />
        ))}
      </svg>
      <div className="absolute" style={{ left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }}>
        <RosterNode card={coordinator} onSelect={onSelectNode} typicalMs={typicalMs} hub />
      </div>
      {positions.map((p, i) => (
        <div
          key={roster[i].id}
          className="absolute"
          style={{ left: `${p.x}%`, top: `${p.y}%`, transform: 'translate(-50%, -50%)' }}
        >
          <RosterNode card={roster[i]} onSelect={onSelectNode} typicalMs={typicalMs} />
        </div>
      ))}
    </div>
  );
}

function RosterNode({
  card,
  onSelect,
  typicalMs,
  hub,
}: {
  card: Card;
  onSelect: (id: string) => void;
  typicalMs: number | null;
  hub?: boolean;
}) {
  const role = hub ? 'coordinator' : card.role ?? 'builder';
  return (
    <button
      onClick={() => onSelect(card.id)}
      style={{ borderLeftColor: SIGNAL[card.status] }}
      className={`text-left bg-panel border border-line border-l-2 rounded-[3px] px-3 py-2 hover:border-line-strong transition-colors ${
        hub ? 'w-52' : 'w-44'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[9px] uppercase tracking-[0.16em] text-fg-faint">{role}</span>
        <span
          className={`h-[7px] w-[7px] shrink-0 ${card.status === 'running' ? 'underway' : ''}`}
          style={{ background: SIGNAL[card.status] }}
        />
      </div>
      <p className="text-xs text-fg leading-snug mt-1 line-clamp-2">{card.title}</p>
      <div className="flex items-center gap-2 mt-1.5 font-mono text-[10px] text-fg-faint">
        <span style={{ color: SIGNAL[card.status] }}>{card.status}</span>
        {card.status === 'running' && <Timing card={card} typicalMs={typicalMs} />}
        {card.cost_usd != null && <span className="tabular-nums">${card.cost_usd.toFixed(3)}</span>}
      </div>
    </button>
  );
}

const DIRECTIVES = [
  { label: 'Status report', message: 'Give a one-paragraph status report: what you have done so far, what is left, and any blockers. Then continue.' },
  { label: 'Wrap up', message: 'Wrap up now: finish the smallest coherent version of your task, make sure it builds, and stop.' },
];

function DirectiveBar({ coordinator, roster }: { coordinator: Card; roster: Card[] }) {
  const [text, setText] = useState('');
  const [flash, setFlash] = useState<string | null>(null);
  const anyRunning = roster.some((c) => c.status === 'running');

  const broadcast = async (body: { message?: string; pause?: boolean }) => {
    try {
      const res = await api<{ action: string; stopped?: number; resumed?: number; queued?: number; skipped?: number }>(
        `/api/swarms/${coordinator.id}/broadcast`,
        { method: 'POST', body: JSON.stringify(body) }
      );
      setFlash(
        res.action === 'pause'
          ? `Paused ${res.stopped} running member(s).`
          : `Directive sent — ${res.resumed ?? 0} resumed, ${res.queued ?? 0} queued for their next pause.`
      );
      setTimeout(() => setFlash(null), 4000);
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err));
    }
  };

  const send = () => {
    const m = text.trim();
    if (!m) return;
    setText('');
    void broadcast({ message: m });
  };

  return (
    <div className="absolute left-0 right-0 bottom-0 px-6 pb-5 pt-8 pointer-events-none">
      <div className="max-w-2xl mx-auto pointer-events-auto">
        {flash && <p className="font-mono text-[11px] text-fg-faint text-center mb-2">{flash}</p>}
        <div className="flex items-center gap-1.5 mb-2 justify-center flex-wrap">
          {DIRECTIVES.map((d) => (
            <button key={d.label} onClick={() => broadcast({ message: d.message })} className={`${BTN_SECONDARY} px-2.5 py-1 text-xs`}>
              {d.label}
            </button>
          ))}
          <button
            onClick={() => broadcast({ pause: true })}
            disabled={!anyRunning}
            className={`${BTN_SECONDARY} px-2.5 py-1 text-xs border-signal-failed/50 text-signal-failed hover:border-signal-failed`}
          >
            <Icon name="stop" className="text-[9px]" /> Pause work
          </button>
        </div>
        <div className="flex items-center gap-2 bg-panel border border-line rounded-[3px] px-2 py-1.5">
          <span className="font-mono text-[10px] uppercase tracking-[0.16em] text-fg-faint pl-1">Direct the crew</span>
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && send()}
            placeholder="Send a directive to every member…"
            className="flex-1 min-w-0 bg-transparent text-sm text-fg placeholder-fg-faint focus:outline-none"
          />
          <button onClick={send} disabled={!text.trim()} className={`${BTN_PRIMARY} px-2.5 py-1`}>
            <Icon name="send" />
          </button>
        </div>
      </div>
    </div>
  );
}

function Stepper({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (n: number) => void }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-sm text-fg-dim">{label}</span>
      <div className="flex items-center gap-2">
        <button onClick={() => onChange(Math.max(min, value - 1))} className={`${BTN_SECONDARY} w-7 h-7 p-0`} disabled={value <= min}>
          −
        </button>
        <span className="font-mono text-sm text-fg w-6 text-center tabular-nums">{value}</span>
        <button onClick={() => onChange(Math.min(max, value + 1))} className={`${BTN_SECONDARY} w-7 h-7 p-0`} disabled={value >= max}>
          +
        </button>
      </div>
    </div>
  );
}

/** Three-step mission wizard: brief → roster → review & launch. */
function MissionWizard({
  models,
  accounts,
  onCancel,
  onLaunched,
}: {
  models: ModelOption[];
  accounts: Account[];
  onCancel: () => void;
  onLaunched: (card: Card) => void;
}) {
  const [step, setStep] = useState(0);
  const [brief, setBrief] = useState('');
  const [builders, setBuilders] = useState(3);
  const [scouts, setScouts] = useState(1);
  const [reviewer, setReviewer] = useState(true);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [account, setAccount] = useState('auto');
  const [safe, setSafe] = useState(true);
  const [busy, setBusy] = useState(false);
  const loggedIn = accounts.filter((a) => a.loggedIn);
  const info = models.find((m) => m.value === model);
  const effortLevels = !model || !info ? ALL_EFFORTS : info.effortLevels;

  const launch = async () => {
    if (!brief.trim() || busy) return;
    setBusy(true);
    try {
      const card = await api<Card>('/api/swarms', {
        method: 'POST',
        body: JSON.stringify({
          brief,
          roster: { builders, scouts, reviewer },
          model,
          effort: effortLevels === null ? '' : effort,
          account,
          mode: safe ? 'acceptEdits' : 'bypassPermissions',
        }),
      });
      onLaunched(card);
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  const crew = builders + scouts + (reviewer ? 1 : 0) + 1;
  const steps = ['Mission', 'Roster', 'Launch'];

  return (
    <div className="absolute inset-0 z-30 bg-ink/80 flex items-center justify-center p-6" onClick={onCancel}>
      <div
        className="w-full max-w-lg bg-panel border border-line rounded-[3px] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-line flex items-center justify-between">
          <span className="flex items-center gap-2">
            <Icon name="swarm" className="text-brass" />
            <span className="font-display font-semibold text-fg">New swarm</span>
          </span>
          <div className="flex items-center gap-1.5">
            {steps.map((s, i) => (
              <span
                key={s}
                className={`font-mono text-[10px] uppercase tracking-[0.14em] px-1.5 py-0.5 rounded-[2px] ${
                  i === step ? 'text-brass border border-brass' : i < step ? 'text-fg-dim' : 'text-fg-faint'
                }`}
              >
                {s}
              </span>
            ))}
          </div>
        </div>

        <div className="p-5 space-y-4 min-h-[13rem]">
          {step === 0 && (
            <>
              <div>
                <p className={`${LABEL} mb-1.5`}>Working folder</p>
                <span className="inline-flex items-center gap-1.5 font-mono text-xs text-fg-dim border border-line rounded-[3px] px-2 py-1">
                  <Icon name="board" className="text-fg-faint" /> this project
                </span>
              </div>
              <div>
                <p className={`${LABEL} mb-1.5`}>Mission brief</p>
                <textarea
                  autoFocus
                  value={brief}
                  onChange={(e) => setBrief(e.target.value)}
                  rows={4}
                  placeholder="Ship the billing MVP — Stripe checkout, pricing page, tests…"
                  className={`${FIELD} w-full resize-none`}
                />
                <p className="text-xs text-fg-faint mt-1.5">
                  The coordinator reads the repo and splits this into parallel work — no need to spell out every task.
                </p>
              </div>
            </>
          )}

          {step === 1 && (
            <>
              <Stepper label="Builders" value={builders} min={1} max={6} onChange={setBuilders} />
              <Stepper label="Scouts (read-only recon)" value={scouts} min={0} max={4} onChange={setScouts} />
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-sm text-fg-dim">Reviewer (final wave)</span>
                <input type="checkbox" checked={reviewer} onChange={(e) => setReviewer(e.target.checked)} className="accent-brass w-4 h-4" />
              </label>
              <div className="border-t border-line pt-3 flex gap-1.5">
                <select value={model} onChange={(e) => setModel(e.target.value)} className={SELECT_CLS} title="Model">
                  <option value="">Default model</option>
                  {models.filter((m) => m.value !== 'default').map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
                <select
                  value={effortLevels === null ? '' : effort}
                  onChange={(e) => setEffort(e.target.value)}
                  disabled={effortLevels === null}
                  className={`${SELECT_CLS} disabled:opacity-40`}
                  title="Effort"
                >
                  <option value="">Default effort</option>
                  {(effortLevels ?? []).map((l) => (
                    <option key={l} value={l}>
                      {l[0].toUpperCase() + l.slice(1)}
                    </option>
                  ))}
                </select>
                {loggedIn.length > 1 && (
                  <select value={account} onChange={(e) => setAccount(e.target.value)} className={SELECT_CLS} title="Account">
                    <option value="auto">Auto</option>
                    {loggedIn.map((a) => (
                      <option key={a.name} value={a.name}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <label className="flex items-center justify-between cursor-pointer">
                <span className="text-sm text-fg-dim">
                  Safe mode <span className="text-fg-faint text-xs">— agents ask before risky actions</span>
                </span>
                <input type="checkbox" checked={safe} onChange={(e) => setSafe(e.target.checked)} className="accent-brass w-4 h-4" />
              </label>
            </>
          )}

          {step === 2 && (
            <dl className="space-y-2.5 font-mono text-xs">
              <Row k="Mission">{brief.trim() || <span className="text-fg-faint">—</span>}</Row>
              <Row k="Crew">
                {crew} agents · 1 coordinator · {builders} builder{builders !== 1 && 's'}
                {scouts > 0 && ` · ${scouts} scout${scouts !== 1 ? 's' : ''}`}
                {reviewer && ' · 1 reviewer'}
              </Row>
              <Row k="Model">{[model || 'default', effortLevels === null ? null : effort].filter(Boolean).join(' · ')}</Row>
              <Row k="Mode">{safe ? 'Safe' : 'Autonomous'}</Row>
            </dl>
          )}
        </div>

        <div className="px-5 py-3.5 border-t border-line flex items-center justify-between">
          <button onClick={step === 0 ? onCancel : () => setStep(step - 1)} className={BTN_QUIET}>
            {step === 0 ? 'Cancel' : 'Back'}
          </button>
          <span className="font-mono text-[10px] text-fg-faint">Step {step + 1} of 3</span>
          {step < 2 ? (
            <button
              onClick={() => setStep(step + 1)}
              disabled={step === 0 && !brief.trim()}
              className={BTN_PRIMARY}
            >
              Next →
            </button>
          ) : (
            <button onClick={launch} disabled={busy || !brief.trim()} className={BTN_PRIMARY}>
              {busy ? 'Launching…' : 'Launch swarm'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <dt className="text-fg-faint uppercase tracking-[0.14em] w-16 shrink-0">{k}</dt>
      <dd className="text-fg-dim flex-1">{children}</dd>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Terminal grid — a wall of live PTYs, each running any installed coding CLI.
// ─────────────────────────────────────────────────────────────────────────────

interface Tool {
  id: string;
  label: string;
  available: boolean;
}
interface Pane {
  id: string;
  tool: string;
}

const XTERM_THEME = {
  background: '#0c1015',
  foreground: '#d8dee6',
  cursor: '#c6883f',
  selectionBackground: 'rgba(198,136,63,0.3)',
  black: '#10141a',
  brightBlack: '#5c6675',
  red: '#b5544a',
  green: '#5f9e6e',
  yellow: '#c6883f',
  blue: '#4a90a4',
  magenta: '#8b96a4',
  cyan: '#4a90a4',
  white: '#d8dee6',
};

const paneKey = () => Math.random().toString(36).slice(2, 9);

function TerminalGrid({ onHome }: { onHome: () => void }) {
  const [tools, setTools] = useState<Tool[]>([]);
  const [panes, setPanes] = useState<Pane[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const handlers = useRef<Map<string, (type: string, data: any) => void>>(new Map());

  useEffect(() => {
    api<Tool[]>('/api/tools')
      .then((t) => {
        setTools(t);
        // Seed a 2×2 wall from the first agents (installed first), else a shell.
        const seed = t.filter((x) => x.id !== 'shell' && x.available).slice(0, 4);
        const ids = seed.length ? seed.map((s) => s.id) : ['shell'];
        while (ids.length < 4) ids.push('shell');
        setPanes(ids.slice(0, 4).map((tool) => ({ id: paneKey(), tool })));
      })
      .catch(() => setPanes([{ id: paneKey(), tool: 'shell' }]));
  }, []);

  useEffect(() => {
    const ws = new WebSocket(`ws://${location.host}/ws`);
    wsRef.current = ws;
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'pty_data' || msg.type === 'pty_exit') {
        handlers.current.get(msg.data.paneId)?.(msg.type, msg.data);
      }
    };
    return () => ws.close();
  }, []);

  const send = useCallback((obj: unknown) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }, []);
  const subscribe = useCallback((id: string, h: (type: string, data: any) => void) => {
    handlers.current.set(id, h);
    return () => handlers.current.delete(id);
  }, []);

  const addPane = () => {
    const p = { id: paneKey(), tool: 'shell' };
    setPanes((ps) => [...ps, p]);
    setActive(p.id);
  };
  const closePane = (id: string) => setPanes((ps) => ps.filter((p) => p.id !== id));
  const setTool = (id: string, tool: string) =>
    setPanes((ps) => ps.map((p) => (p.id === id ? { ...p, id: paneKey(), tool } : p)));

  return (
    <div className="h-screen flex flex-col bg-ink font-sans">
      <header className="px-6 py-3.5 border-b border-line flex items-center gap-4">
        <button onClick={onHome} title="Home" className="flex items-center gap-2 hover:opacity-80">
          <Icon name="waterline" className="text-brass text-[18px] translate-y-0.5" />
          <span className="font-display font-bold text-[15px] tracking-[0.22em] text-fg">SLIPWAY</span>
        </button>
        <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-fg-faint border-l border-line pl-4">Terminals</span>
        <span className="font-mono text-[10px] text-fg-faint">
          {tools.filter((t) => t.available && t.id !== 'shell').length} agent CLI(s) installed
        </span>
        <button onClick={addPane} className={`${BTN_SECONDARY} ml-auto`}>
          <Icon name="add" /> Add pane
        </button>
      </header>
      <div
        className="flex-1 min-h-0 grid gap-px bg-line overflow-hidden"
        style={{ gridTemplateColumns: `repeat(${panes.length <= 1 ? 1 : 2}, minmax(0, 1fr))` }}
      >
        {panes.map((pane) => (
          <TerminalPane
            key={pane.id}
            pane={pane}
            tools={tools}
            send={send}
            subscribe={subscribe}
            active={active === pane.id}
            onFocus={() => setActive(pane.id)}
            onChangeTool={(tool) => setTool(pane.id, tool)}
            onClose={panes.length > 1 ? () => closePane(pane.id) : undefined}
          />
        ))}
        {panes.length === 0 && <div className="bg-ink" />}
      </div>
    </div>
  );
}

function TerminalPane({
  pane,
  tools,
  send,
  subscribe,
  active,
  onFocus,
  onChangeTool,
  onClose,
}: {
  pane: Pane;
  tools: Tool[];
  send: (obj: unknown) => void;
  subscribe: (id: string, h: (type: string, data: any) => void) => () => void;
  active: boolean;
  onFocus: () => void;
  onChangeTool: (tool: string) => void;
  onClose?: () => void;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  const [exited, setExited] = useState<number | null>(null);
  const tool = tools.find((t) => t.id === pane.tool);
  const unavailable = tool ? !tool.available : false;

  useEffect(() => {
    if (unavailable || !mountRef.current) return;
    setExited(null);
    const term = new Terminal({
      theme: XTERM_THEME,
      fontFamily: "'IBM Plex Mono', ui-monospace, monospace",
      fontSize: 12,
      cursorBlink: true,
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(mountRef.current);
    try {
      fit.fit();
    } catch {
      /* not laid out yet */
    }
    send({ t: 'pty_start', paneId: pane.id, tool: pane.tool, cols: term.cols, rows: term.rows });
    const d = term.onData((data) => send({ t: 'pty_input', paneId: pane.id, data }));
    const unsub = subscribe(pane.id, (type, data) => {
      if (type === 'pty_data') term.write(data.chunk);
      else if (type === 'pty_exit') setExited(data.code);
    });
    const onResize = () => {
      try {
        fit.fit();
        send({ t: 'pty_resize', paneId: pane.id, cols: term.cols, rows: term.rows });
      } catch {
        /* pane hidden */
      }
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(mountRef.current);
    return () => {
      d.dispose();
      unsub();
      ro.disconnect();
      send({ t: 'pty_kill', paneId: pane.id });
      term.dispose();
    };
  }, [pane.id, pane.tool, unavailable, send, subscribe]);

  return (
    <div
      onClick={onFocus}
      className="bg-well flex flex-col min-h-0 min-w-0 relative"
      style={{ boxShadow: active ? 'inset 2px 0 0 var(--color-brass)' : 'inset 2px 0 0 transparent' }}
    >
      <div className="flex items-center gap-2 px-2.5 py-1.5 border-b border-line bg-panel shrink-0">
        <span className="font-mono text-[9px] uppercase tracking-[0.16em] text-fg-faint">{tool?.label ?? pane.tool}</span>
        <select
          value={pane.tool}
          onChange={(e) => onChangeTool(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          className="bg-transparent text-[11px] font-mono text-fg-dim focus:outline-none cursor-pointer ml-auto"
          title="Switch CLI (restarts the pane)"
        >
          {tools.map((t) => (
            <option key={t.id} value={t.id} disabled={!t.available} className="bg-panel">
              {t.label}
              {t.available ? '' : ' — not installed'}
            </option>
          ))}
        </select>
        {onClose && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            className="text-fg-faint hover:text-signal-failed text-xs"
            title="Close pane"
          >
            <Icon name="close" />
          </button>
        )}
      </div>
      {unavailable ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 text-center px-4">
          <span className="text-fg-faint text-[28px]">
            <Icon name="terminal" />
          </span>
          <p className="font-mono text-xs text-fg-dim">
            <span className="text-fg">{tool?.label}</span> is not installed
          </p>
          <p className="font-mono text-[10px] text-fg-faint">Pick another CLI above, or install it and reopen.</p>
        </div>
      ) : (
        <div className="flex-1 min-h-0 relative">
          <div ref={mountRef} className="absolute inset-0 p-1.5" />
          {exited != null && (
            <div className="absolute bottom-0 left-0 right-0 px-2 py-1 bg-panel border-t border-line font-mono text-[10px] text-fg-faint">
              exited ({exited}) — switch CLI above to restart
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Bridge — talk to your fleet. Local Whisper STT (transformers.js, in-browser),
// a live waveform, and a router that turns speech into a card or a swarm.
// ─────────────────────────────────────────────────────────────────────────────

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };

/** Read a transcript for swarm intent and a builder count. */
function parseIntent(text: string): { swarm: boolean; builders: number } {
  const t = text.toLowerCase();
  const swarm = /\b(swarm|team|crew|roster|fleet|builders?|scouts?|in parallel|spin up)\b/.test(t);
  let builders = 3;
  const m = t.match(/(\d+|one|two|three|four|five|six)\s+(?:builders?|agents?|people|devs?)/);
  if (m) builders = NUMBER_WORDS[m[1]] ?? Math.min(6, Math.max(1, parseInt(m[1], 10) || 3));
  return { swarm, builders };
}

type BridgeStatus = 'idle' | 'loading' | 'listening' | 'transcribing';

interface LogLine {
  role: 'you' | 'bridge';
  text: string;
}

function BridgeVoice({
  onHome,
  onGoToSwarm,
}: {
  models: ModelOption[];
  accounts: Account[];
  onHome: () => void;
  onGoToSwarm: () => void;
}) {
  const [status, setStatus] = useState<BridgeStatus>('idle');
  const [log, setLog] = useState<LogLine[]>([]);
  const [pending, setPending] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [typed, setTyped] = useState('');

  const transcriberRef = useRef<any>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rafRef = useRef<number>(0);
  const audioCtxRef = useRef<AudioContext | null>(null);

  useEffect(() => () => stopMeter(), []);

  const stopMeter = () => {
    cancelAnimationFrame(rafRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
  };

  // Lazy-load the Whisper pipeline the first time it is needed. First run
  // downloads the model (~40 MB) from the HF hub; cached locally after that.
  const ensureModel = async () => {
    if (transcriberRef.current) return transcriberRef.current;
    setStatus('loading');
    setNote('Warming up the on-device model (first run downloads ~40 MB)…');
    const { pipeline, env } = await import('@huggingface/transformers');
    env.allowLocalModels = false;
    // Pin dtype to q8. The default picks a 4-bit (q4) decoder whose MatMulNBits
    // op the onnxruntime-web WASM backend can't load ("Missing required scale"),
    // which crashes session creation. q8 is well-supported and still small.
    const t = await pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny.en', {
      dtype: { encoder_model: 'fp32', decoder_model_merged: 'q8' },
    });
    transcriberRef.current = t;
    setNote(null);
    return t;
  };

  const drawWave = (analyser: AnalyserNode) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d')!;
    const buf = new Uint8Array(analyser.frequencyBinCount);
    const render = () => {
      analyser.getByteFrequencyData(buf);
      const { width, height } = canvas;
      ctx.clearRect(0, 0, width, height);
      const bars = 48;
      const step = Math.floor(buf.length / bars);
      const bw = width / bars;
      ctx.fillStyle = getComputedStyle(canvas).getPropertyValue('--wave') || '#4a90a4';
      for (let i = 0; i < bars; i++) {
        const v = buf[i * step] / 255;
        const h = Math.max(2, v * height * 0.9);
        ctx.fillRect(i * bw + bw * 0.2, (height - h) / 2, bw * 0.6, h);
      }
      rafRef.current = requestAnimationFrame(render);
    };
    render();
  };

  const startListening = async () => {
    try {
      await ensureModel();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      drawWave(analyser);

      chunksRef.current = [];
      const rec = new MediaRecorder(stream);
      recorderRef.current = rec;
      rec.ondataavailable = (e) => e.data.size && chunksRef.current.push(e.data);
      rec.start();
      setStatus('listening');
      setNote(null);
    } catch (err) {
      setStatus('idle');
      setNote(err instanceof Error ? err.message : 'Could not access the microphone.');
    }
  };

  const stopListening = async () => {
    const rec = recorderRef.current;
    if (!rec) return;
    setStatus('transcribing');
    const done = new Promise<Blob>((resolve) => {
      rec.onstop = () => resolve(new Blob(chunksRef.current, { type: 'audio/webm' }));
    });
    rec.stop();
    stopMeter();
    const blob = await done;
    try {
      const arrayBuf = await blob.arrayBuffer();
      const actx = new AudioContext({ sampleRate: 16000 });
      const audioBuf = await actx.decodeAudioData(arrayBuf);
      const audio = audioBuf.getChannelData(0);
      await actx.close();
      const out = await transcriberRef.current(audio);
      const text = (out?.text ?? '').trim();
      setStatus('idle');
      if (text) {
        setLog((l) => [...l, { role: 'you', text }]);
        setPending(text);
      } else {
        setNote('Nothing heard — try again.');
      }
    } catch (err) {
      setStatus('idle');
      setNote(err instanceof Error ? err.message : 'Transcription failed.');
    }
  };

  const act = async (text: string, mode: 'swarm' | 'card') => {
    setPending(null);
    try {
      if (mode === 'swarm') {
        const { builders } = parseIntent(text);
        await api<Card>('/api/swarms', {
          method: 'POST',
          body: JSON.stringify({ brief: text, roster: { builders, scouts: 0, reviewer: true }, mode: 'acceptEdits' }),
        });
        setLog((l) => [...l, { role: 'bridge', text: `Dispatched a swarm — ${builders} builder${builders !== 1 ? 's' : ''} on it. Opening the board.` }]);
        setTimeout(onGoToSwarm, 900);
      } else {
        await api<Card>('/api/cards', {
          method: 'POST',
          body: JSON.stringify({ prompt: text, permissionMode: 'bypassPermissions' }),
        });
        setLog((l) => [...l, { role: 'bridge', text: 'Logged a card on the board.' }]);
      }
    } catch (err) {
      setLog((l) => [...l, { role: 'bridge', text: `Failed: ${err instanceof Error ? err.message : String(err)}` }]);
    }
  };

  const submitTyped = () => {
    const t = typed.trim();
    if (!t) return;
    setTyped('');
    setLog((l) => [...l, { role: 'you', text: t }]);
    setPending(t);
  };

  const suggestion = pending ? parseIntent(pending) : null;
  const listening = status === 'listening';

  return (
    <div className="h-screen flex flex-col bg-ink font-sans" style={{ ['--wave' as any]: 'var(--color-signal-running)' }}>
      <header className="px-6 py-3.5 border-b border-line flex items-center gap-4">
        <button onClick={onHome} title="Home" className="flex items-center gap-2 hover:opacity-80">
          <Icon name="waterline" className="text-brass text-[18px] translate-y-0.5" />
          <span className="font-display font-bold text-[15px] tracking-[0.22em] text-fg">SLIPWAY</span>
        </button>
        <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-fg-faint border-l border-line pl-4">Bridge · voice</span>
      </header>

      <div className="flex-1 min-h-0 flex flex-col items-center px-6">
        <div className="mt-10 flex flex-col items-center gap-5">
          <button
            onClick={listening ? stopListening : startListening}
            disabled={status === 'loading' || status === 'transcribing'}
            className="relative h-28 w-28 rounded-full border border-line-strong bg-panel flex items-center justify-center hover:border-brass transition-colors disabled:opacity-60"
            style={{ boxShadow: listening ? '0 0 0 1px var(--color-brass)' : undefined }}
          >
            <span className={`text-[30px] ${listening ? 'text-brass' : 'text-fg-dim'}`}>
              <Icon name="voice" />
            </span>
          </button>
          <canvas ref={canvasRef} width={320} height={44} className="w-80 h-11" />
          <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-fg-faint">
            {status === 'loading'
              ? 'Warming up…'
              : status === 'listening'
                ? 'Listening — tap to send'
                : status === 'transcribing'
                  ? 'Transcribing…'
                  : 'Tap to talk'}
          </p>
          {note && <p className="text-xs text-fg-faint max-w-md text-center">{note}</p>}
        </div>

        <div className="mt-8 w-full max-w-xl flex-1 min-h-0 flex flex-col">
          <p className={`${LABEL} mb-2 text-center`}>Transmission log</p>
          <div className="flex-1 overflow-y-auto space-y-2 pb-4">
            {log.length === 0 && (
              <p className="text-center text-xs text-fg-faint">Talk. Your whole fleet listens — “spin up three builders and fix the failing checkout tests.”</p>
            )}
            {log.map((l, i) => (
              <div key={i} className="flex gap-3 text-sm">
                <span className={`font-mono text-[10px] uppercase tracking-[0.14em] pt-0.5 shrink-0 ${l.role === 'you' ? 'text-brass' : 'text-signal-running'}`}>
                  {l.role}
                </span>
                <span className={l.role === 'you' ? 'text-fg' : 'text-fg-dim'}>{l.text}</span>
              </div>
            ))}
            {pending && (
              <div className="border border-line border-l-2 border-l-brass bg-panel rounded-[3px] p-3 mt-1">
                <p className="text-xs text-fg-dim mb-2">
                  {suggestion?.swarm
                    ? `Sounds like a swarm — ${suggestion.builders} builder${suggestion.builders !== 1 ? 's' : ''}.`
                    : 'Turn this into work?'}
                </p>
                <div className="flex gap-1.5">
                  <button onClick={() => act(pending, 'swarm')} className={`${suggestion?.swarm ? BTN_PRIMARY : BTN_SECONDARY} px-2.5 py-1 text-xs`}>
                    Launch swarm
                  </button>
                  <button onClick={() => act(pending, 'card')} className={`${suggestion?.swarm ? BTN_SECONDARY : BTN_PRIMARY} px-2.5 py-1 text-xs`}>
                    Make a card
                  </button>
                  <button onClick={() => setPending(null)} className={`${BTN_QUIET} px-2.5 py-1 text-xs`}>
                    Dismiss
                  </button>
                </div>
              </div>
            )}
          </div>
          <div className="flex items-center gap-2 border-t border-line pt-3 pb-4">
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && submitTyped()}
              placeholder="…or type a command (works without a mic)"
              className="flex-1 min-w-0 bg-transparent text-sm text-fg placeholder-fg-faint focus:outline-none"
            />
            <button onClick={submitTyped} disabled={!typed.trim()} className={`${BTN_SECONDARY} px-2.5 py-1`}>
              <Icon name="send" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Memory — a project knowledge graph agents read and grow. Markdown notes linked
// by [[wikilinks]], laid out with a small force simulation.
// ─────────────────────────────────────────────────────────────────────────────

const MEM_COLOR: Record<string, string> = {
  architecture: 'var(--color-brass)',
  decisions: 'var(--color-signal-running)',
  bugs: 'var(--color-signal-failed)',
  reference: 'var(--color-signal-backlog)',
};
const memColor = (c: string) => MEM_COLOR[c] ?? 'var(--color-fg-dim)';

/** Fruchterman–Reingold-ish layout, run to convergence once per graph change,
 *  then normalised into a padded box. Deterministic seed → stable positions. */
function forceLayout(
  memories: Memory[],
  links: { source: string; target: string }[]
): Map<string, { x: number; y: number }> {
  const n = memories.length;
  const out = new Map<string, { x: number; y: number }>();
  if (n === 0) return out;
  if (n === 1) {
    out.set(memories[0].name, { x: 50, y: 50 });
    return out;
  }
  const idx = new Map(memories.map((m, i) => [m.name, i]));
  const pos = memories.map((_, i) => ({
    x: 50 + 30 * Math.cos((2 * Math.PI * i) / n),
    y: 50 + 30 * Math.sin((2 * Math.PI * i) / n),
  }));
  const edges = links
    .map((l) => [idx.get(l.source), idx.get(l.target)] as [number | undefined, number | undefined])
    .filter(([a, b]) => a != null && b != null) as [number, number][];
  const k = 22;
  const iters = 300;
  for (let it = 0; it < iters; it++) {
    const disp = pos.map(() => ({ x: 0, y: 0 }));
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let dx = pos[i].x - pos[j].x;
        let dy = pos[i].y - pos[j].y;
        const d = Math.hypot(dx, dy) || 0.01;
        const f = (k * k) / d;
        dx /= d;
        dy /= d;
        disp[i].x += dx * f;
        disp[i].y += dy * f;
        disp[j].x -= dx * f;
        disp[j].y -= dy * f;
      }
    }
    for (const [a, b] of edges) {
      let dx = pos[a].x - pos[b].x;
      let dy = pos[a].y - pos[b].y;
      const d = Math.hypot(dx, dy) || 0.01;
      const f = (d * d) / k;
      dx /= d;
      dy /= d;
      disp[a].x -= dx * f;
      disp[a].y -= dy * f;
      disp[b].x += dx * f;
      disp[b].y += dy * f;
    }
    const temp = 3 * (1 - it / iters);
    for (let i = 0; i < n; i++) {
      const d = Math.hypot(disp[i].x, disp[i].y) || 0.01;
      const m = Math.min(d, temp);
      pos[i].x += (disp[i].x / d) * m + (50 - pos[i].x) * 0.008;
      pos[i].y += (disp[i].y / d) * m + (50 - pos[i].y) * 0.008;
    }
  }
  const xs = pos.map((p) => p.x);
  const ys = pos.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const sx = maxX - minX || 1;
  const sy = maxY - minY || 1;
  memories.forEach((m, i) => out.set(m.name, { x: 9 + ((pos[i].x - minX) / sx) * 82, y: 11 + ((pos[i].y - minY) / sy) * 78 }));
  return out;
}

function MemorySurface({ onHome }: { onHome: () => void }) {
  const [graph, setGraph] = useState<MemoryGraph>({ memories: [], links: [], orphans: [] });
  const [selected, setSelected] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<Memory | 'new' | null>(null);

  const load = useCallback(() => {
    api<MemoryGraph>('/api/memory')
      .then(setGraph)
      .catch(() => {});
  }, []);
  useEffect(() => load(), [load]);
  useEffect(() => {
    const ws = new WebSocket(`ws://${location.host}/ws`);
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'memory_update') load();
    };
    return () => ws.close();
  }, [load]);

  const layout = useMemo(() => forceLayout(graph.memories, graph.links), [graph]);
  const sel = graph.memories.find((m) => m.name === selected) ?? null;
  const outgoing = sel ? sel.links.filter((t) => graph.memories.some((m) => m.name === t)) : [];
  const backlinks = sel ? graph.links.filter((l) => l.target === sel.name).map((l) => l.source) : [];
  const neighbours = new Set<string>([...outgoing, ...backlinks, ...(sel ? [sel.name] : [])]);

  const byCategory = useMemo(() => {
    const filtered = graph.memories.filter(
      (m) => !q.trim() || (m.title + ' ' + m.summary + ' ' + m.category).toLowerCase().includes(q.toLowerCase())
    );
    const groups = new Map<string, Memory[]>();
    for (const m of filtered) {
      if (!groups.has(m.category)) groups.set(m.category, []);
      groups.get(m.category)!.push(m);
    }
    return groups;
  }, [graph.memories, q]);

  return (
    <div className="h-screen flex flex-col bg-ink font-sans">
      <header className="px-6 py-3.5 border-b border-line flex items-center gap-4">
        <button onClick={onHome} title="Home" className="flex items-center gap-2 hover:opacity-80">
          <Icon name="waterline" className="text-brass text-[18px] translate-y-0.5" />
          <span className="font-display font-bold text-[15px] tracking-[0.22em] text-fg">SLIPWAY</span>
        </button>
        <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-fg-faint border-l border-line pl-4">Memory</span>
        <span className="font-mono text-[10px] text-fg-faint">
          {graph.memories.length} memories · {graph.links.length} links · {graph.orphans.length} orphan
          {graph.orphans.length !== 1 ? 's' : ''}
        </span>
        <button onClick={() => setEditing('new')} className={`${BTN_PRIMARY} ml-auto`}>
          <Icon name="add" /> Memory
        </button>
      </header>

      <div className="flex-1 min-h-0 flex">
        <aside className="w-64 shrink-0 border-r border-line flex flex-col">
          <div className="p-2.5 border-b border-line">
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search memories…"
              className={`${FIELD} w-full py-1.5 text-xs`}
            />
          </div>
          <div className="flex-1 overflow-y-auto py-1">
            {graph.memories.length === 0 && (
              <p className="text-fg-faint text-xs px-3 pt-4 leading-relaxed">
                No memories yet. Agents write them as they work, or add one with “+ Memory”.
              </p>
            )}
            {[...byCategory.entries()].map(([cat, mems]) => (
              <div key={cat} className="mb-1">
                <p className="px-3 pt-2 pb-1 font-mono text-[9px] uppercase tracking-[0.16em]" style={{ color: memColor(cat) }}>
                  {cat}
                </p>
                {mems.map((m) => (
                  <button
                    key={m.name}
                    onClick={() => setSelected(m.name)}
                    className={`w-full text-left px-3 py-1.5 flex items-center gap-2 hover:bg-panel/60 ${selected === m.name ? 'bg-panel' : ''}`}
                  >
                    <span className="h-[6px] w-[6px] rounded-full shrink-0" style={{ background: memColor(m.category) }} />
                    <span className="truncate text-sm text-fg-dim">{m.title}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        </aside>

        <div className="flex-1 min-h-0 relative overflow-hidden">
          {graph.memories.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center gap-3 text-center px-6">
              <span className="text-fg-faint text-[40px]">
                <Icon name="memory" />
              </span>
              <p className="text-sm text-fg-dim max-w-sm">
                Memory that compounds across every agent. Decisions, architecture notes and gotchas recorded here ride along
                in every future card and swarm.
              </p>
            </div>
          ) : (
            <>
              <svg className="absolute inset-0 w-full h-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
                {graph.links.map((l, i) => {
                  const a = layout.get(l.source);
                  const b = layout.get(l.target);
                  if (!a || !b) return null;
                  const active = selected != null && (l.source === selected || l.target === selected);
                  return (
                    <line
                      key={i}
                      x1={a.x}
                      y1={a.y}
                      x2={b.x}
                      y2={b.y}
                      stroke={active ? 'var(--color-brass)' : 'var(--color-line-strong)'}
                      strokeWidth={active ? 1 : 0.6}
                      strokeOpacity={selected == null ? 0.5 : active ? 0.8 : 0.15}
                      vectorEffect="non-scaling-stroke"
                    />
                  );
                })}
              </svg>
              {graph.memories.map((m) => {
                const p = layout.get(m.name);
                if (!p) return null;
                const dim = selected != null && !neighbours.has(m.name);
                const isSel = selected === m.name;
                return (
                  <button
                    key={m.name}
                    onClick={() => setSelected(m.name)}
                    className="absolute flex flex-col items-center gap-1 -translate-x-1/2 -translate-y-1/2 transition-opacity"
                    style={{ left: `${p.x}%`, top: `${p.y}%`, opacity: dim ? 0.35 : 1 }}
                  >
                    <span
                      className="rounded-full"
                      style={{
                        width: isSel ? 20 : 14,
                        height: isSel ? 20 : 14,
                        background: `color-mix(in srgb, ${memColor(m.category)} 30%, transparent)`,
                        border: `1.5px solid ${memColor(m.category)}`,
                        boxShadow: isSel ? `0 0 0 3px color-mix(in srgb, ${memColor(m.category)} 25%, transparent)` : undefined,
                      }}
                    />
                    <span className={`font-mono text-[10px] whitespace-nowrap ${isSel ? 'text-fg' : 'text-fg-dim'}`}>{m.title}</span>
                  </button>
                );
              })}
            </>
          )}
        </div>

        {sel && (
          <aside className="w-72 shrink-0 border-l border-line flex flex-col">
            <div className="p-4 border-b border-line">
              <div className="flex items-start justify-between gap-2">
                <h2 className="font-display font-semibold text-fg leading-tight">{sel.title}</h2>
                <button onClick={() => setSelected(null)} className="text-fg-faint hover:text-fg shrink-0">
                  <Icon name="close" />
                </button>
              </div>
              <span className="inline-block mt-1.5 font-mono text-[9px] uppercase tracking-[0.16em]" style={{ color: memColor(sel.category) }}>
                {sel.category}
              </span>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
              <MemoryBody body={sel.body} onLink={(name) => graph.memories.some((m) => m.name === name) && setSelected(name)} />
              <Connections label="Connections" names={outgoing} memories={graph.memories} onPick={setSelected} />
              <Connections label="Backlinks" names={backlinks} memories={graph.memories} onPick={setSelected} />
            </div>
            <div className="p-3 border-t border-line flex gap-1.5">
              <button onClick={() => setEditing(sel)} className={`${BTN_SECONDARY} flex-1`}>
                <Icon name="pencil" /> Edit
              </button>
              <button
                onClick={() => {
                  if (window.confirm(`Delete memory “${sel.title}”?`)) {
                    api(`/api/memory/${sel.name}`, { method: 'DELETE' }).then(() => {
                      setSelected(null);
                      load();
                    });
                  }
                }}
                className={`${BTN_SECONDARY} hover:border-signal-failed hover:text-signal-failed`}
              >
                <Icon name="trash" />
              </button>
            </div>
          </aside>
        )}
      </div>

      {editing && (
        <MemoryEditor
          memory={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(name) => {
            setEditing(null);
            setSelected(name);
            load();
          }}
        />
      )}
    </div>
  );
}

/** Render a memory body, turning [[wikilinks]] into clickable jumps. */
function MemoryBody({ body, onLink }: { body: string; onLink: (name: string) => void }) {
  const parts = body.split(/(\[\[[^\]]+\]\])/g);
  return (
    <p className="text-sm text-fg-dim leading-relaxed whitespace-pre-wrap">
      {parts.map((part, i) => {
        const m = part.match(/^\[\[([^\]]+)\]\]$/);
        if (!m) return <span key={i}>{part}</span>;
        const slug = m[1].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        return (
          <button key={i} onClick={() => onLink(slug)} className="text-brass hover:underline">
            {m[1]}
          </button>
        );
      })}
    </p>
  );
}

function Connections({
  label,
  names,
  memories,
  onPick,
}: {
  label: string;
  names: string[];
  memories: Memory[];
  onPick: (name: string) => void;
}) {
  if (names.length === 0) return null;
  return (
    <div>
      <p className={`${LABEL} mb-1.5`}>{label}</p>
      <div className="space-y-1">
        {names.map((n) => {
          const m = memories.find((x) => x.name === n);
          return (
            <button
              key={n}
              onClick={() => onPick(n)}
              className="w-full text-left flex items-center gap-2 text-sm text-fg-dim hover:text-fg"
            >
              <span className="h-[6px] w-[6px] rounded-full shrink-0" style={{ background: memColor(m?.category ?? 'reference') }} />
              <span className="truncate">{m?.title ?? n}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function MemoryEditor({
  memory,
  onClose,
  onSaved,
}: {
  memory: Memory | null;
  onClose: () => void;
  onSaved: (name: string) => void;
}) {
  const [title, setTitle] = useState(memory?.title ?? '');
  const [category, setCategory] = useState(memory?.category ?? 'architecture');
  const [body, setBody] = useState(memory?.body ?? '');
  const [busy, setBusy] = useState(false);
  const cats = ['architecture', 'decisions', 'bugs', 'reference'];

  const save = async () => {
    if (!title.trim() || !body.trim() || busy) return;
    setBusy(true);
    try {
      const mem = memory
        ? await api<Memory>(`/api/memory/${memory.name}`, {
            method: 'PATCH',
            body: JSON.stringify({ title, category, body }),
          })
        : await api<Memory>('/api/memory', { method: 'POST', body: JSON.stringify({ title, category, body }) });
      onSaved(mem.name);
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div className="absolute inset-0 z-30 bg-ink/80 flex items-center justify-center p-6" onClick={onClose}>
      <div className="w-full max-w-lg bg-panel border border-line rounded-[3px] shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-3.5 border-b border-line flex items-center gap-2">
          <Icon name="memory" className="text-brass" />
          <span className="font-display font-semibold text-fg">{memory ? 'Edit memory' : 'New memory'}</span>
        </div>
        <div className="p-5 space-y-3">
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" autoFocus className={`${FIELD} w-full`} />
          <div className="flex gap-1.5">
            {cats.map((c) => (
              <button
                key={c}
                onClick={() => setCategory(c)}
                className={`font-mono text-[10px] uppercase tracking-[0.14em] px-2 py-1 rounded-[2px] border ${
                  category === c ? 'text-ink' : 'text-fg-faint border-line hover:border-line-strong'
                }`}
                style={category === c ? { background: memColor(c), borderColor: memColor(c) } : undefined}
              >
                {c}
              </button>
            ))}
          </div>
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={6}
            placeholder="The fact, in a sentence or two. Link related notes with [[their-title]]."
            className={`${FIELD} w-full resize-none`}
          />
        </div>
        <div className="px-5 py-3.5 border-t border-line flex items-center justify-between">
          <button onClick={onClose} className={BTN_QUIET}>
            Cancel
          </button>
          <button onClick={save} disabled={busy || !title.trim() || !body.trim()} className={BTN_PRIMARY}>
            {busy ? 'Saving…' : 'Save memory'}
          </button>
        </div>
      </div>
    </div>
  );
}
