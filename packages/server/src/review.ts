import { query } from '@anthropic-ai/claude-agent-sdk';

/** One cheap single-turn Haiku call over the diff: change summary + risk notes. */
export async function summarizeDiff(cwd: string, title: string, diff: string): Promise<string | null> {
  if (!diff.trim()) return null;
  const truncated = diff.length > 60_000 ? diff.slice(0, 60_000) + '\n…(truncated)' : diff;
  try {
    const session = query({
      prompt: `You are reviewing a code change titled "${title}". Reply with exactly two short sections in markdown: "**Summary:**" (1-2 sentences, what changed and why it satisfies the task) and "**Risks:**" (bullet list of concrete risks or "none spotted"). No preamble.\n\n\`\`\`diff\n${truncated}\n\`\`\``,
      options: {
        cwd,
        model: 'claude-haiku-4-5',
        maxTurns: 1,
        allowedTools: [],
        permissionMode: 'default',
        settingSources: [],
      },
    });
    for await (const message of session) {
      if (message.type === 'result' && message.subtype === 'success') return message.result;
    }
  } catch {
    // summaries are best-effort; the diff itself is always shown
  }
  return null;
}
