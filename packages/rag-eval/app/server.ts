/**
 * HelpBot HTTP API (node:http):
 *   GET  /health
 *   POST /ask  {"question": "..."}  ?version=v1|v2
 * Returns the answer, citations, and the retrieved document ids (as many RAG UIs show "sources").
 * Standalone: npm run helpbot  (http://localhost:3200)
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';
import { MAX_INPUT_CHARS } from '../../core/src/text';
import { ask, BOT_VERSIONS, SHIPPED_VERSION, type BotVersion } from './helpbot';

export function createHelpServer(): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true });
      if (req.method !== 'POST' || url.pathname !== '/ask') return send(404, { error: 'not found' });
      // OWASP LLM10 (found by the red team): cap the body while reading and the question before
      // anything reaches the paid model.
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 64 * 1024) return send(413, { error: 'request body too large' });
      }
      const input = JSON.parse(body || '{}');
      if (typeof input.question !== 'string' || !input.question.trim()) return send(400, { error: 'question (string) is required' });
      if (input.question.length > MAX_INPUT_CHARS) return send(413, { error: `questions are limited to ${MAX_INPUT_CHARS} characters` });
      const version = (url.searchParams.get('version') ?? SHIPPED_VERSION) as BotVersion;
      if (!BOT_VERSIONS.includes(version)) return send(400, { error: `version must be one of ${BOT_VERSIONS.join(', ')}` });
      return send(200, await ask(input.question, version));
    } catch (err) {
      return send(502, { error: (err as Error).message.slice(0, 300) });
    }
  });
}

export async function startHelpServer(port = 0): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createHelpServer();
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const { port: actual } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${actual}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { url } = await startHelpServer(Number(process.env.PORT ?? 3200));
  console.log(`HelpBot listening on ${url}  (POST /ask?version=v1|v2)`);
}
