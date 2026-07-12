import { query } from '@anthropic-ai/claude-agent-sdk';

export interface ReviewVerdict {
  approve: boolean;
  notes: string;
}

/** A read-only reviewer agent: inspects the diff (and, if needed, the code in
 *  the worktree) against the card's requirements and returns a hard verdict.
 *  Used as the merge gate for autopilot chains. */
export async function reviewDiff(
  cwd: string,
  title: string,
  requirements: string,
  diff: string
): Promise<ReviewVerdict | null> {
  const truncated = diff.length > 60_000 ? diff.slice(0, 60_000) + '\n…(truncated)' : diff;
  try {
    const session = query({
      prompt: `You are a strict but pragmatic code reviewer gating an automated merge.

Task title: "${title}"
Task requirements:
${requirements.slice(0, 3000)}

The diff below is the complete change. You may Read files in the working directory to check context, but you cannot modify anything.

Judge only: does the change correctly implement the requirements, without obvious bugs or broken behavior? Style nits are not grounds for rejection.

Your FIRST line must be exactly \`VERDICT: APPROVE\` or \`VERDICT: REJECT\`, followed by 1-4 short bullet points of justification (for REJECT, make them actionable fixes).

\`\`\`diff
${truncated}
\`\`\``,
      options: {
        cwd,
        maxTurns: 8,
        allowedTools: ['Read', 'Glob', 'Grep'],
        permissionMode: 'default',
        settingSources: [],
      },
    });
    for await (const message of session) {
      if (message.type === 'result' && message.subtype === 'success') {
        const text = message.result ?? '';
        const match = text.match(/VERDICT:\s*(APPROVE|REJECT)/i);
        if (!match) return null;
        return {
          approve: match[1].toUpperCase() === 'APPROVE',
          notes: text.replace(/^.*VERDICT:\s*(APPROVE|REJECT)\s*/is, '').trim() || text.trim(),
        };
      }
    }
  } catch {
    // no verdict → caller parks the card for a human
  }
  return null;
}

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
