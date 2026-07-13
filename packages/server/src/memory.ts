import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** A single project memory: one markdown file under .slipway/memory, with
 *  frontmatter and a body that links to other memories via [[wikilinks]].
 *  The store is shared across every card and swarm so knowledge compounds. */
export interface Memory {
  name: string; // slug = filename without .md
  title: string;
  category: string; // architecture | decisions | bugs | reference (free-form)
  summary: string; // first real line of the body — the fact in one glance
  body: string;
  links: string[]; // outgoing wikilink slugs
  created: number;
  updated: number;
}

export const MEMORY_CATEGORIES = ['architecture', 'decisions', 'bugs', 'reference'];

function memDir(projectDir: string): string {
  return join(projectDir, '.slipway', 'memory');
}

export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'memory'
  );
}

function parse(name: string, raw: string): Memory {
  let title = name;
  let category = 'reference';
  let created = 0;
  let updated = 0;
  let body = raw;
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (m) {
    body = m[2];
    for (const line of m[1].split('\n')) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const k = line.slice(0, i).trim();
      const v = line.slice(i + 1).trim();
      if (k === 'title') title = v || title;
      else if (k === 'category') category = v.toLowerCase() || category;
      else if (k === 'created') created = Number(v) || 0;
      else if (k === 'updated') updated = Number(v) || 0;
    }
  }
  const links = [...body.matchAll(/\[\[([^\]]+)\]\]/g)].map((x) => slugify(x[1]));
  const summary =
    body
      .split('\n')
      .map((l) => l.replace(/\[\[([^\]]+)\]\]/g, '$1').trim())
      .find((l) => l && !l.startsWith('#')) ?? '';
  return {
    name,
    title,
    category,
    summary: summary.slice(0, 160),
    body: body.trim(),
    links: [...new Set(links)].filter((l) => l !== name),
    created,
    updated,
  };
}

export function listMemories(projectDir: string): Memory[] {
  const dir = memDir(projectDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => parse(f.replace(/\.md$/, ''), readFileSync(join(dir, f), 'utf8')))
    .sort((a, b) => b.updated - a.updated);
}

export function getMemory(projectDir: string, name: string): Memory | null {
  const f = join(memDir(projectDir), `${slugify(name)}.md`);
  if (!existsSync(f)) return null;
  return parse(slugify(name), readFileSync(f, 'utf8'));
}

/** Create or overwrite a memory. Returns the stored record. */
export function writeMemory(
  projectDir: string,
  input: { name?: string; title: string; category?: string; body: string }
): Memory {
  const dir = memDir(projectDir);
  mkdirSync(dir, { recursive: true });
  const name = slugify(input.name?.trim() || input.title);
  const existing = getMemory(projectDir, name);
  const now = Date.now();
  const created = existing?.created || now;
  const category = (input.category || existing?.category || 'reference').toLowerCase();
  const front = `---\ntitle: ${input.title.trim()}\ncategory: ${category}\ncreated: ${created}\nupdated: ${now}\n---\n`;
  writeFileSync(join(dir, `${name}.md`), `${front}${input.body.trim()}\n`);
  return getMemory(projectDir, name)!;
}

export function deleteMemory(projectDir: string, name: string): boolean {
  const f = join(memDir(projectDir), `${slugify(name)}.md`);
  if (!existsSync(f)) return false;
  rmSync(f);
  return true;
}

export interface MemoryGraph {
  memories: Memory[];
  links: { source: string; target: string }[];
  orphans: string[]; // memories with no in- or out-links to existing notes
}

export function memoryGraph(projectDir: string): MemoryGraph {
  const memories = listMemories(projectDir);
  const known = new Set(memories.map((m) => m.name));
  const links: { source: string; target: string }[] = [];
  const connected = new Set<string>();
  for (const m of memories) {
    for (const t of m.links) {
      if (known.has(t)) {
        links.push({ source: m.name, target: t });
        connected.add(m.name);
        connected.add(t);
      }
    }
  }
  const orphans = memories.filter((m) => !connected.has(m.name)).map((m) => m.name);
  return { memories, links, orphans };
}

/** Compact, cache-friendly index appended to every agent's system prompt: the
 *  full catalogue by category, one line each. Full bodies are NOT included —
 *  the summary carries the fact, keeping the token cost bounded as memory
 *  grows. Always ends with how to contribute. */
export function memoryDigest(projectDir: string): string {
  const memories = listMemories(projectDir);
  const contribute =
    'To record a durable fact (an architecture note, a decision and its rationale, or a bug/gotcha), emit a fenced ```slipway-memory``` block: ' +
    '{"title": "...", "category": "architecture|decisions|bugs|reference", "body": "one or two sentences; link related notes with [[their-slug]]"}. ' +
    'Only record things worth remembering for future work — not routine progress.';
  if (memories.length === 0) {
    return `PROJECT MEMORY is currently empty.\n${contribute}`;
  }
  const byCat = new Map<string, Memory[]>();
  for (const m of memories) {
    if (!byCat.has(m.category)) byCat.set(m.category, []);
    byCat.get(m.category)!.push(m);
  }
  let out = 'PROJECT MEMORY — shared knowledge from earlier work (consult before re-deriving anything):\n';
  for (const [cat, mems] of byCat) {
    out += `\n${cat.toUpperCase()}\n`;
    for (const m of mems) out += `- [[${m.name}]] ${m.title}${m.summary ? ` — ${m.summary}` : ''}\n`;
  }
  return `${out}\n${contribute}`;
}
