// The viewer is a separate, opt-in loopback listener. It has no route to
// the owner board or the agent API, even if the caller supplies credentials.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from '../core/sqlite.mjs';
import { MeshError } from '../core/db.mjs';
import { checkHeaders, checkQuery, refused } from '../core/refusals.mjs';
import { listenHere, sendJson } from '../protocols/http.mjs';
import { loadPage, threadPage } from '../ui/threads/page.mjs';
import { conversations } from './conversations.mjs';
import { screenFrame } from './viewer-frame.mjs';

export function viewerFrame(home) {
  const db = new DatabaseSync(join(home, 'mesh.db'), { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1250; BEGIN');
    return screenFrame(conversations(db, { home, includeOwner: false }));
  } finally { db.close(); }
}

function checkRequest(req, port) {
  checkHeaders(req);
  checkQuery(new URL(req.url, 'http://localhost').searchParams);
  const headers = req.headers;
  const localHost = ['127.0.0.1','localhost','[::1]'].some(name => name + ':' + port === headers.host);
  const localClient = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  if (!localHost || !localClient) throw new MeshError('forbidden', 'Use the local viewer address');
  if (headers.origin && headers.origin !== 'http://' + headers.host)
    throw new MeshError('forbidden', 'Foreign origin');
  if (headers['sec-fetch-site'] && !['none','same-origin'].includes(headers['sec-fetch-site']) &&
      !(req.url === '/' && headers['sec-fetch-mode'] === 'navigate'))
    throw new MeshError('forbidden', 'Cross-site request');
  if (headers.authorization || headers['x-agentmesh-session']) throw new MeshError('forbidden', 'Viewer credentials are not accepted');
  if (!['GET','HEAD'].includes(req.method) || headers['transfer-encoding'] || Number(headers['content-length']))
    throw new MeshError('forbidden', 'Read-only viewer');
  if (req.url !== '/' && req.url !== '/api/viewer') throw new MeshError('not_found', 'Unknown viewer route');
}

export function serveViewer(home, port = 0) {
  viewerFrame(home); // Check the real journal before opening a socket. Never create or migrate it.
  const controller = readFileSync(new URL('../ui/threads/viewer.js', import.meta.url), 'utf8');
  const display = { mode:'private', ephemeral:true, navigation:'<span>Read only</span>', controller };
  const { html, csp } = loadPage(threadPage({ display }));
  const server = createServer((req, res) => {
    res.setHeader('cache-control','no-store');
    res.setHeader('referrer-policy','no-referrer');
    res.setHeader('cross-origin-resource-policy','same-origin');
    res.setHeader('x-content-type-options','nosniff');
    try {
      checkRequest(req, server.address().port);
      if (req.url === '/') return res.writeHead(200, { 'content-type':'text/html; charset=utf-8', 'content-security-policy':csp }).end(html);
      return sendJson(res, 200, viewerFrame(home));
    } catch (error) {
      if (error instanceof MeshError) {
        refused('viewer refused request', error.message, error.claims);
        return res.writeHead(error.status).end();
      }
      console.error('agentmesh: viewer unavailable', error.message);
      return res.writeHead(503).end();
    }
  });
  server.maxConnections = 24;
  return listenHere(server, port);
}
