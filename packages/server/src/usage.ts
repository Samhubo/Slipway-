import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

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

interface RawLimit {
  kind?: string;
  percent?: number;
  resets_at?: string;
  scope?: { model?: { display_name?: string } } | null;
}

let cache: { at: number; data: UsageData | null } = { at: 0, data: null };

function labelFor(limit: RawLimit): string {
  if (limit.kind === 'session') return 'Session (5h)';
  if (limit.kind === 'weekly_all') return 'Weekly · all models';
  const model = limit.scope?.model?.display_name;
  if (model) return `Weekly · ${model}`;
  return limit.kind ?? 'limit';
}

/** Subscription utilization from the same OAuth endpoint Claude Code's /usage
 *  reads, so the percentages match what Claude Code itself would show.
 *  Returns null when there is no OAuth login (e.g. plain API key). */
export async function getUsage(): Promise<UsageData | null> {
  if (Date.now() - cache.at < 60_000) return cache.data;
  try {
    const creds = JSON.parse(readFileSync(join(homedir(), '.claude', '.credentials.json'), 'utf8'));
    const oauth = creds.claudeAiOauth ?? creds;
    if (!oauth.accessToken) throw new Error('no oauth token');
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        Authorization: `Bearer ${oauth.accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`usage endpoint returned ${res.status}`);
    const raw = (await res.json()) as { limits?: RawLimit[] };
    const limits = (raw.limits ?? [])
      .filter((l) => typeof l.percent === 'number')
      .map((l) => ({
        kind: l.kind ?? 'limit',
        label: labelFor(l),
        percent: l.percent!,
        resetsAt: l.resets_at ?? null,
      }));
    cache = { at: Date.now(), data: { subscription: oauth.subscriptionType ?? null, limits } };
  } catch {
    cache = { at: Date.now(), data: null };
  }
  return cache.data;
}
