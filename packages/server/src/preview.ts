import Fastify from 'fastify';
import { Readable } from 'node:stream';
import { LENS_SCRIPT } from './lens-script.js';

export interface LensPayload {
  instruction: string;
  selector: string;
  component: string | null;
  source: { file: string; line: number } | null;
  outerHTML: string;
  page: string;
}

const HOP_BY_HOP = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'accept-encoding',
]);

/** Mirrors the user's dev server 1:1 on its own port, injecting the Lens
 *  overlay into every HTML page. Same-origin from the page's point of view,
 *  so the overlay can POST back without CORS. */
export async function startPreviewProxy(opts: {
  target: string;
  port: number;
  host?: string;
  onLens: (payload: LensPayload) => Promise<void>;
}): Promise<{ url: string; close: () => Promise<void> }> {
  const { target, port, host = '127.0.0.1' } = opts;
  const app = Fastify({ logger: false });

  // Forward request bodies untouched.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

  app.get('/__slipway_lens.js', async (_req, reply) => {
    reply.type('application/javascript').send(LENS_SCRIPT);
  });

  app.post('/__slipway/lens', async (req, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req.body as Readable) chunks.push(chunk as Buffer);
    const payload = JSON.parse(Buffer.concat(chunks).toString()) as LensPayload;
    if (!payload.instruction?.trim()) return reply.code(400).send({ error: 'instruction required' });
    await opts.onLens(payload);
    return { ok: true };
  });

  app.all('*', async (req, reply) => {
    const url = new URL(req.url, target);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(k.toLowerCase()) && typeof v === 'string') headers[k] = v;
    }
    let upstream: Response;
    try {
      upstream = await fetch(url, {
        method: req.method,
        headers,
        ...(req.method !== 'GET' && req.method !== 'HEAD' && req.body
          ? { body: Readable.toWeb(req.body as Readable) as ReadableStream, duplex: 'half' as const }
          : {}),
        redirect: 'manual',
      });
    } catch {
      return reply
        .code(502)
        .type('text/html')
        .send(`<h2>Slipway preview</h2><p>Dev server not reachable at <code>${target}</code>. Start it, then reload.</p>`);
    }

    reply.code(upstream.status);
    upstream.headers.forEach((v, k) => {
      if (!HOP_BY_HOP.has(k) && k !== 'content-length' && k !== 'content-encoding' && k !== 'content-security-policy') {
        reply.header(k, v);
      }
    });

    const contentType = upstream.headers.get('content-type') ?? '';
    if (contentType.includes('text/html')) {
      let html = await upstream.text();
      const tag = '<script src="/__slipway_lens.js"></script>';
      html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${tag}</body>`) : html + tag;
      return reply.send(html);
    }
    return reply.send(upstream.body ? Readable.fromWeb(upstream.body as never) : undefined);
  });

  await app.listen({ port, host });
  return { url: `http://${host}:${port}`, close: () => app.close() };
}
