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

const caches = new Map<string, { at: number; data: UsageData | null }>();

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
export async function getUsageFor(credentialsPath: string): Promise<UsageData | null> {
  const cached = caches.get(credentialsPath);
  if (cached && Date.now() - cached.at < 60_000) return cached.data;
  let data: UsageData | null = null;
  try {
    const creds = JSON.parse(readFileSync(credentialsPath, 'utf8'));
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
    data = { subscription: oauth.subscriptionType ?? null, limits };
  } catch {
    data = null;
  }
  caches.set(credentialsPath, { at: Date.now(), data });
  return data;
}

export function getUsage(): Promise<UsageData | null> {
  return getUsageFor(join(homedir(), '.claude', '.credentials.json'));
}
