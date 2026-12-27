// The hub's network port: /mcp, A2A and plain REST, for agents that hold a token. The web board is on a separate port and never served here.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { checkTokens } from '../core/config.mjs';
import { MeshError } from '../core/db.mjs';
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
    .on('end', () => size > limit ? fail(Object.assign(new Error('Request too large'), { status: 413 })) : done(Buffer.concat(chunks).toString('utf8')))
    .on('error', fail);
});

export const sendJson = (res, status, data) => res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(JSON.stringify(data));

/** ctx: { db, repos, host? }. publicUrl is what other machines use to reach this hub, for the agent cards. */
export function serveHub(ctx, { tokens = {}, host = '127.0.0.1', port = 9100, publicUrl } = {}) {
  const identify = authenticator(tokens);
  const route = async (req, res, path, me) => {
    if (path === '/mcp') {
      if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST', 'x-agentmesh-agent': me }).end(); // Stateless: every request stands alone. "agentmesh join" reads whose token it has from this.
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
    return answer ? sendJson(res, answer.status, answer.data) : sendJson(res, 404, { error: 'Not found' });
  };
  const server = createServer(async (req, res) => {
    let me;
    try { // Nothing a request does may reject unhandled: that would stop the hub for every agent.
      const path = req.url.split('?')[0];
      if (path === '/.well-known/agent-card.json' && req.method === 'GET') return sendJson(res, 200, hubCard(publicUrl ?? `http://${req.headers.host}`));
      me = identify(req.headers.authorization);
      if (!me) return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      await route(req, res, path, me);
    } catch (error) {
      if (!(error instanceof MeshError) && error.status !== 413) console.error(`agentmesh: request${me ? ` from ${me}` : ''} failed:`, error);
      if (res.headersSent) return res.end();
      sendJson(res, error.status ?? 500, { error: error instanceof MeshError || error.status === 413 ? error.message : 'Internal error' });
    }
  });
  return server.listen(port, host);
}
