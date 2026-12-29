// The hub's network port: /mcp, A2A and plain REST, for agents that hold a token. The web board is on a separate port and never served here.
import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { checkTokens } from '../core/config.mjs';
import { MeshError } from '../core/db.mjs';
import { refused } from '../core/refusals.mjs';
import { agentCard, cancelTask, handleRpc, hubCard, readTask } from './a2a.mjs';
import { meshServer } from './mcp.mjs';
import { rest } from './rest.mjs';

const MAX_REQUEST = 1_048_576;
const digest = value => createHash('sha256').update(value).digest();

/** Returns a function that turns an Authorization header into an agent name. Tokens are compared as hashes, in constant time. */
export function authenticator(tokens) {
  const known = Object.entries(checkTokens(tokens)).map(([name, token]) => [name, digest(token)]);
  return header => {
    const presented = digest(/^Bearer\s+(\S+)$/i.exec(header ?? '')?.[1] ?? '');
    let found; // Checks every token, so timing does not show which one matched.
    for (const [name, expected] of known) if (timingSafeEqual(expected, presented)) found = name;
    return found;
  };
}

/** Reads a request body. Over the limit it keeps draining without storing, so the sender gets a clean 413. */
export const readBody = (req, limit = MAX_REQUEST) => new Promise((done, fail) => {
  const chunks = [];
  let size = 0;
  req.on('data', chunk => { size += chunk.length; if (size <= limit) chunks.push(chunk); })
    .on('end', () => size > limit ? fail(new MeshError('too_large', 'Request too large')) : done(Buffer.concat(chunks).toString('utf8')))
    .on('error', fail);
});

export const sendJson = (res, status, data) => res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(JSON.stringify(data));

// No browser and no fetch() opens these ports (https://fetch.spec.whatwg.org/#port-blocking). Windows can give one away, because its range of free ports may begin at 1024.
const CLOSED = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);
/** Waits until a server listens. asked: the port from the settings. For 0 the system chooses one, and this moves on when it is one that nobody can open. */
export async function listening(server, asked = 0) {
  if (!server.listening) await once(server, 'listening');
  const { address, port } = server.address();
  if (asked || !CLOSED.has(port)) return;
  await new Promise(done => server.close(done));
  return listening(server.listen(0, address));
}

/** ctx: { db, repos, host? }. publicUrl is what other machines use to reach this hub, for the agent cards. */
export function serveHub(ctx, { tokens = {}, host = '127.0.0.1', port = 9100, publicUrl } = {}) {
  const identify = authenticator(tokens);
  const route = async (req, res, path, me) => {
    if (path === '/mcp') {
      if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST', 'x-agentmesh-agent': me }).end(); // Stateless: every request stands alone. "agentmesh join" reads whose token it has from this. Every MCP client tries it once, so it is not in the log.
      const server = meshServer(ctx, me), transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      return transport.handleRequest(req, res);
    }
    const base = publicUrl ?? `http://${req.headers.host}`;
    const agent = /^\/agents\/([a-z0-9][a-z0-9-]{0,31})(\/a2a|\/\.well-known\/agent-card\.json)$/.exec(path);
    if (agent?.[2] === '/a2a' && req.method === 'POST') return handleRpc(ctx, me, agent[1], await readBody(req), res);
    if (agent && agent[2] !== '/a2a' && req.method === 'GET') return sendJson(res, 200, agentCard(ctx.db, base, agent[1]));
    const task = /^\/v1\/tasks\/([\w-]{1,64})(\/cancel)?$/.exec(path);
    if (task && !task[2] && req.method === 'GET') return sendJson(res, 200, readTask(ctx, me, null, task[1]));
    if (task?.[2] && req.method === 'POST') return sendJson(res, 200, await cancelTask(ctx, me, null, task[1]));
    const answer = await rest(ctx, me, { method: req.method, path, query: new URLSearchParams(req.url.split('?').slice(1).join('?')), body: () => readBody(req) });
    if (!answer) throw new MeshError('not_found', 'Not found');
    return sendJson(res, answer.status, answer.data);
  };
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0]; // Without the query, which can hold anything.
    let me;
    const refuse = (reason, claims) => refused(`the hub refused ${req.method} ${path.slice(0, 200)}${me ? ` from ${me}` : ''}`, reason, claims);
    try { // Nothing a request does may reject unhandled: that would stop the hub for every agent.
      if (path === '/.well-known/agent-card.json' && req.method === 'GET') return sendJson(res, 200, hubCard(publicUrl ?? `http://${req.headers.host}`));
      me = identify(req.headers.authorization);
      if (!me) { refuse('It has no valid token'); return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end(); }
      await route(req, res, path, me);
    } catch (error) {
      const known = error instanceof MeshError;
      if (known) refuse(error.message, error.claims); else console.error(`agentmesh: request${me ? ` from ${me}` : ''} failed:`, error);
      if (res.headersSent) return res.end();
      sendJson(res, known ? error.status : 500, { error: known ? error.message : 'Internal error' });
    }
  });
  return server.listen(port, host);
}
