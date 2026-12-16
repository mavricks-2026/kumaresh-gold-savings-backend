import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { accountRoutes } from './accounts.mjs';
import { commerceRoutes } from './commerce.mjs';
import { ApiError, assert, openStore } from './store.mjs';

const maxBodyBytes = 16_384;

async function readBody(req) {
  if (!['POST', 'PUT'].includes(req.method)) return {};
  assert(Number(req.headers['content-length'] ?? 0) <= maxBodyBytes, 413, 'Request body too large');
  const buffers = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    assert(length <= maxBodyBytes, 413, 'Request body too large');
    buffers.push(chunk);
  }
  if (!length) return {};
  assert(/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''), 415, 'Use application/json');
  let body;
  try {
    body = JSON.parse(Buffer.concat(buffers).toString('utf8'));
  } catch {
    throw new ApiError(400, 'Invalid JSON');
  }
  assert(body && typeof body === 'object' && !Array.isArray(body), 400, 'Expected a JSON object');
  return body;
}

function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

export function createDemoServer(filename) {
  const store = openStore(filename);
  const routes = [];
  function route(method, path, handler, options = {}) {
    const parts = ('/v1' + path).slice(1).split('/');
    routes.push({ method, parts, handler, public: options.public === true, allowRecovery: options.allowRecovery === true });
  }

  route('GET', '/health', () => ({ status: 'ok', mode: 'demo' }), { public: true });
  const authenticate = accountRoutes(route, store);
  commerceRoutes(route, store);

  const server = createServer({ requestTimeout: 15_000 }, async (req, res) => {
    try {
      assert(req.socket.remoteAddress === '127.0.0.1' || req.socket.remoteAddress === '::1', 403, 'Demo is local only');
      const url = new URL(req.url, 'http://localhost');
      const parts = url.pathname.slice(1).split('/');
      const match = routes.find((candidate) => candidate.method === req.method &&
        candidate.parts.length === parts.length &&
        candidate.parts.every((part, index) => part.startsWith(':') || part === parts[index]));
      assert(match, 404, 'Endpoint not found');
      const params = Object.fromEntries(match.parts.flatMap((part, index) =>
        part.startsWith(':') ? [[part.slice(1), parts[index]]] : []));
      const body = await readBody(req);
      const user = match.public ? null : authenticate(req.headers.authorization, match.allowRecovery);
      send(res, 200, match.handler({ user, params, body, url, req }));
    } catch (error) {
      req.resume();
      if (error instanceof ApiError) {
        send(res, error.status, { error: error.message });
      } else {
        console.error(error);
        send(res, 500, { error: 'Internal server error' });
      }
    }
  });
  server.once('close', store.close);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv.includes('--demo')) {
    console.error('Run with --demo to enable the local sample backend.');
    process.exitCode = 1;
  } else {
    const port = Number(process.env.PORT ?? 3000);
    const server = createDemoServer(process.env.DB_PATH ?? 'kumaresh-demo.sqlite');
    server.listen(port, '127.0.0.1', () => {
      console.log('Kumaresh demo API listening at http://127.0.0.1:' + server.address().port + '/v1');
    });
  }
}
