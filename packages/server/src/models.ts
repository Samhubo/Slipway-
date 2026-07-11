import { query } from '@anthropic-ai/claude-agent-sdk';

export interface ModelOption {
  value: string;
  label: string;
  description: string;
  effortLevels: string[] | null;
}

let cache: ModelOption[] | null = null;
let pending: Promise<ModelOption[]> | null = null;

/** The models this login can actually use, straight from the CLI (same list
 *  Claude Code's /model shows). Fetched once per server run via a throwaway
 *  session that is aborted immediately after the control request. */
export function getModels(): Promise<ModelOption[]> {
  if (cache) return Promise.resolve(cache);
  pending ??= (async () => {
    const abort = new AbortController();
    try {
      const session = query({
        prompt: 'ping',
        options: { abortController: abort, maxTurns: 1, allowedTools: [], settingSources: [] },
      });
      const models = await session.supportedModels();
      cache = models.map((m) => ({
        value: m.value,
        label: m.displayName,
        description: m.description ?? '',
        effortLevels: m.supportedEffortLevels ?? null,
      }));
    } catch {
      cache = [];
    } finally {
      abort.abort();
      pending = null;
    }
    return cache!;
  })();
  return pending;
}
