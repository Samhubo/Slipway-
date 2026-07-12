# ⛵ Slipway

**An open, local-first agentic development workspace built on the Claude Agent SDK.**
Kanban cards that dispatch coding agents into isolated git worktrees, an automatic
verification loop that tests every change against your *running app*, click-to-prompt
on a live preview, and a per-turn checkpoint timeline.

![Board](docs/board.png)
![Session](docs/session.png)

## Quick start

```sh
cd your-project
npx slipway          # starts the server and opens http://127.0.0.1:4177
```

Auth uses whatever your environment already has: an `ANTHROPIC_API_KEY` or your
existing Claude Code login. No accounts, no cloud — everything runs on your machine
and state lives in `<project>/.slipway/`.

## How it works

| Surface | What it does |
|---|---|
| **Board** | Backlog → Running → Review → Done. Drag a card to *Running* to dispatch a Claude agent. Each card gets its own git worktree (`.slipway/worktrees/<id>`) and branch, so any number run in parallel. |
| **Session** | Live stream of the agent's turns and tool calls. Tool-permission prompts surface here — Allow/Deny from the browser, and a deny message steers the agent. |
| **Review** | Diff vs the base branch, plus an AI-generated summary and risk notes. **Accept** squash-merges the worktree into your branch; **Send back** resumes the agent's session with your comment; **Discard** throws it all away. |
| **Vibe Check** | After every agent run: build → test → boot your app → screenshot routes in Chromium → catch console errors → visual-diff vs last-good. Failures are fed back to the agent automatically (bounded retries), so cards arrive in Review already verified. |
| **Preview + Lens** | A proxy of your dev server with an overlay: arm the Lens, click any element, type an instruction — a card is created carrying the exact selector, element HTML, and (for React dev builds) component/source hints. |
| **Timeline** | Every agent turn that changed files becomes a checkpoint (a commit on the card's disposable branch). One click restores the worktree to any turn. Accept squashes them away, so your history stays clean. |

## Configuration

Optional, per project: `.slipway/config.json`

```json
{
  "verify": {
    "build": "npm run build",
    "test": "npm test",
    "app": {
      "command": "npm run dev",
      "url": "http://localhost:5173",
      "routes": ["/", "/dashboard"],
      "readyTimeoutMs": 60000
    },
    "retries": 2,
    "threshold": 0.02
  },
  "preview": { "url": "http://localhost:5173" }
}
```

Every verify step is optional; omit the file entirely and cards just skip verification.
The preview proxy serves on `port + 1` (default `4178`) and falls back to `verify.app.url`
when `preview.url` is not set. Screenshots need Playwright's browser once:
`npx playwright install chromium`.

## Autopilot (swarm mode)

Tick **🎯 Spec Coach** and **🚀 Autopilot** together on a card: the coach interviews you,
generates a chain of small implementation cards, then builds them **sequentially and
hands-free** — each card is verified by the Vibe Check pipeline, judged by a read-only
**Reviewer agent** (`VERDICT: APPROVE/REJECT` against the card's requirements), and
squash-merged automatically on approval before the next card dispatches. A rejected card
gets one retry with the reviewer's notes; anything still failing parks in Review for you
(with a desktop notification). Autopilot also works on single cards, and manual cards can
opt into the reviewer pass with `"reviewer": true` in `.slipway/config.json`.

## Multiple Claude accounts

The Accounts panel (bottom of the sidebar) shows live usage bars per account and lets you
add more logins with **＋ add**: each account gets an isolated `CLAUDE_CONFIG_DIR` under
`~/.config/slipway/accounts/<name>`, and a terminal window opens for the one-time
`claude setup-token` OAuth flow. Cards then have an account selector — pin a card to an
account, or leave it on **Auto** to route each dispatch to the account with the most
5-hour headroom. Accounts run in parallel with fully separate quota pools.

## Development

```sh
pnpm install
pnpm build                 # web (Vite) → server (tsc) → cli (tsc)
node packages/cli/dist/index.js --no-open --port 4177   # run against cwd
```

Monorepo layout:

- `packages/server` — Fastify + WebSocket hub, SQLite (`.slipway/slipway.db`), Agent SDK session manager, worktree/checkpoint managers, verify pipeline, preview proxy.
- `packages/web` — React + Tailwind UI (built to `dist/`, served by the server).
- `packages/cli` — the `slipway` bin.

## Known limitations (v0.1)

- Preview proxy doesn't forward WebSockets yet, so Vite HMR won't hot-reload inside the Preview tab (manual reload works).
- React source hints (`file:line`) rely on `_debugSource`, which React 19 dev builds no longer emit; the selector + element-HTML fallback always works.
- Restoring a checkpoint doesn't rewind the agent's conversation memory — a sent-back agent may believe its later changes still exist.
- Files tracked in the base branch but deleted after a restored checkpoint can linger in the worktree.
