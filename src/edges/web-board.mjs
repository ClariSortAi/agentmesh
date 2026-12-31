// The web board, for the owner. It answers this machine only. Any program here can send it a request, so a passkey proves that it is the owner.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { listAgents, timeline } from '../core/brief.mjs';
import { hasExchange, routeFor, sendAsk } from '../core/ask.mjs';
import { question } from '../protocols/ask.mjs';
import { localActions } from './actions/index.mjs';
import { directCalls } from './direct.mjs';
import { conversations } from './conversations.mjs';
import { coverage } from './coverage.mjs';
import { inspectConversation } from './inspect.mjs';
import { loadPage, threadPage, ownerPage } from '../ui/threads/page.mjs';
import { MeshError, tx } from '../core/db.mjs';
import { MAX_BODY, lastWake, listCommunities, listThreads, pinThread, post, readThread, withReceipts } from '../core/forum.mjs';
import { HEARTBEAT_MS, reconcile } from '../core/reconciler.mjs';
import { MAX_NOTE, acknowledge, bringBack, spots } from '../core/blindspots.mjs';
import { agentNow } from '../core/now.mjs';
import { activeReceivers } from '../core/live.mjs';
import { programs, rosterView } from '../core/roster.mjs';
import { hasPasskey } from '../core/owner.mjs';
import { check, checkHeaders, checkJson, checkQuery, claimInvalid, headerClaims, refused } from '../core/refusals.mjs';
import { OWNER, SYSTEM, visible } from '../core/scopes.mjs';
import { listSessions } from '../core/sessions.mjs';
import { cancel, listTasks, respond } from '../core/tasks.mjs';
import { checkNoBody, listenHere, readBody, sendJson } from '../protocols/http.mjs';
import { workOverview } from '../core/work.mjs';
import { workCall, workTools } from '../protocols/work.mjs';
import { proof, signIn, signInInputs } from './sign-in.mjs';

const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'use 1-32 lowercase letters, digits or hyphens');
const id = z.number().int().positive(), body = z.string().trim().min(1).max(MAX_BODY), title = z.string().trim().min(1).max(200);
const hours = z.coerce.number().int().min(1).max(168);
/** Every change that the board accepts, with what it takes. */
const boardWork = { me: OWNER, kind:'owner', binding:null };
export const inputs = {
  '/api/ask': question.required({ expected: true }),
  '/api/actions/refresh': z.strictObject({}),
  '/api/work': z.discriminatedUnion('operation', ['open','update','follow'].map(op =>
    z.strictObject({ operation:z.literal(op), data:workTools['work_'+op].schema }))),
  '/api/posts': z.strictObject({ body, title: title.optional(), community: name.optional(), re: id.optional(), to: name.optional() }),
  '/api/pin': z.strictObject({ id, pinned: z.boolean() }),
  '/api/kickoff': z.strictObject({ title, body: z.string().trim().min(1).max(6000), agents: z.array(name).min(1).max(20) }),
  '/api/tasks/respond': z.strictObject({ id: z.string(), revision: id, reply: z.string().max(MAX_BODY).optional(), decision: z.enum(['approve', 'decline']).optional(), proof: proof.optional() }),
  '/api/tasks/cancel': z.strictObject({ id: z.string() }),
  '/api/spots/ack': z.strictObject({ id: z.string().max(64), note: z.string().max(MAX_NOTE).optional() }),
  '/api/spots/back': z.strictObject({ id: z.string().max(64) }),
  '/api/discover': z.strictObject({}),
  '/api/discover/add': z.strictObject({ id: z.string().max(64) }),
  '/api/discover/ignore': z.strictObject({ id: z.string().max(64) }),
  '/api/discover/connect': z.strictObject({ id: z.string().max(64) }),
  ...signInInputs,
};
/** What needs no sign-in once there is a passkey: the sign-in itself, and an approval, which carries a proof of its own. */
const isFree = (path, input) => Object.hasOwn(signInInputs, path) || (path === '/api/tasks/respond' && input.decision === 'approve');

function pages(page = fileURLToPath(new URL('../ui/board.html', import.meta.url))) {
  return { board: loadPage(ownerPage(readFileSync(page, 'utf8'))), threads: loadPage(threadPage()) };
}

/** A package update does not replace the pages held in memory by an existing hub.
 * Check both self-contained pages. The version printed by the CLI can be the same. */
export async function boardStatus(port, homepage) {
  const read = async path => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(3000), redirect: 'error' });
    return (await response.text()).replaceAll('\r\n', '\n');
  };
  const home = homepage ?? await read('/');
  if (!home.includes('<title>AgentMesh</title>')) return 'other';
  const { threads, board } = pages();
  if (home !== threads.html) return 'different';
  // A missing full board must not make "up" start a second hub.
  const full = await read('/board').catch(() => null);
  return full === board.html ? 'current' : 'different';
}

// Room replies remain available without promising inbox delivery to a live-only connector.
function boardPost(db, input) {
  return tx(db, () => {
    const result = post(db, OWNER, input);
    if (input.to && routeFor(db, boardWork, { to: input.to, community: result.community }).code === 'listener_required')
      throw new MeshError('forbidden', 'This agent needs a listener. Choose a sender in Ask, or post to the thread without notifying it.');
    return result;
  });
}

/** Starts one thread and addresses every chosen agent in it, all or nothing. */
export const kickoff = (db, { title, body, agents }, proven = false) => tx(db, () => {
  const team = [...new Set(agents)], root = post(db, OWNER, { proven, title, body: `${team.map(a => `@${a}`).join(' ')}\n\n${body}` });
  for (const agent of team) boardPost(db, { proven, to: agent, re: root.id, body: `@${agent} you're on this one. Read the first post, say what you can take on, and build on what the others say.` });
  return { id: root.id };
});

/** starts: the agents that the worker may start for a message. They answer by themselves only while that worker is running. discovery: looks for agents on this computer. */
export function serveBoard({ db, home, host = hostname(), starts = [], discovery = null }, { port = 8787, page } = {}) {
  const { board, threads } = pages(page);
  const actions = localActions(home);
  // A tunnel or a hostile website can also reach a loopback port, but it arrives with a different Host header.
  const isLocal = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
    && ['localhost', '127.0.0.1', '[::1]'].some(name => `${name}:${server.address().port}` === (req.headers.host ?? '').toLowerCase());

  const origin = () => `http://localhost:${server.address().port}`, owner = signIn(db, origin);
  const said = db.prepare('SELECT sender, body FROM messages WHERE id = ?');
  /** The list shows the start of the newest message, so a thread can be followed without opening it. */
  const withLast = t => { const m = said.get(t.lastId); return { ...t, last: { from: m.sender, text: m.body.replace(/\s+/g, ' ').trim().slice(0, 280) } }; };

  const read = (path, query, session) => {
    if (path === '/api/owner') return owner.view(session);
    if (path === '/api/route') {
      const { source = OWNER, to } = check(z.strictObject({ source: name.optional(), to: name }), Object.fromEntries(query));
      if (query.getAll('to').length !== 1 || query.getAll('source').length > 1)
        throw new MeshError('invalid', 'Choose a single sender and recipient.');
      if (source !== OWNER && !listAgents(db).some(a => a.name === source))
        throw new MeshError('not_found', 'That sender is unavailable.');
      return routeFor(db, { me: source }, { to });
    }
    if (path === '/api/actions') {
      if (hasPasskey(db) && !owner.has(session)) throw new MeshError('sign_in','Sign in to open action history.');
      return actions();
    }
    if (path === '/api/conversations') return conversations(db, { home, includeOwner: true });
    const key = /^\/api\/conversations\/(m[1-9]\d{0,15}|[dt][a-f0-9]{24})$/.exec(path)?.[1];
    if (key || path === '/api/coverage') {
      if (hasPasskey(db) && !owner.has(session)) throw new MeshError('sign_in','Sign in to read the evidence.');
      if (key) return inspectConversation(db,{home,key});
      for (const name of query.keys()) {
        if (!['expect','hours'].includes(name) || query.getAll(name).length !== 1)
          throw new MeshError('invalid','Use each coverage filter once.');
      }
      // Unused registrations belong only in the owner's picker, never the viewer or the observed totals.
      const report = coverage(conversations(db,{home,includeRegistered:true}),Object.fromEntries(query));
      const registered = listAgents(db).map(a=>a.name).filter(n=>n!=='owner'&&n!=='agentmesh').sort();
      return { ...report, registered };
    }
    if (['/api/work','/api/work/routes','/api/work/checks'].includes(path)) {
      const args = Object.fromEntries(query);
      for (const key of ['id','limit','before']) if (Object.hasOwn(args,key)) args[key]=Number(args[key]);
      return workCall(db,boardWork,path === '/api/work' ? 'work_status' : 'work_'+path.split('/').at(-1),args);
    }
    if (path === '/api/communities') return { communities: listCommunities(db, OWNER) };
    if (path === '/api/threads') return { threads: listThreads(db, OWNER, query.get('community')).map(withLast) };
    if (path === '/api/timeline') {
      const data = timeline(db, OWNER, { hours: check(hours, query.get('hours') ?? 24, 'hours') });
      const direct = directCalls(home, new Set(listAgents(db).map(a => a.name)), Date.parse(data.from), Date.parse(data.to));
      if (direct.length) data.direct = direct;
      return data;
    }
    if (path === '/api/discover') return discovery?.view() ?? rosterView(db, { auto: false });
    if (path === '/api/agents') {
      const running = programs(db), receivers = activeReceivers(db);
      const agents = listAgents(db).filter(a => a.name !== SYSTEM).map(a => {
        const p = running.get(a.name);
        return {
          name: a.name, now: agentNow(db, OWNER, a, { once: true }),
          program: p ? { ...p, connects: discovery?.connects(p.harness) ?? false } : null,
          workingOn: a.working_on, workingOnSince: a.working_on_since, checkedAt: a.meta?.checked_at ?? null,
          lastSeen: a.last_seen ?? a.last_heartbeat, workerHeartbeat: a.last_heartbeat, health: a.health,
          summary: a.summary, harness: a.harness, wake: lastWake(db, a.name),
          answers: starts.includes(a.name) && a.health === 'ok' && Date.parse(a.last_heartbeat) > Date.now() - HEARTBEAT_MS,
          peerListeners: receivers.get(a.name) ?? [],
          ownerRoute: routeFor(db, boardWork, { to: a.name }),
          sessions: listSessions(db, OWNER, { agent: a.name, once: true })
        };
      });
      // A listener can accept questions from peers without accepting one from the board.
      // Discovery and sensor reports alone cannot establish a working connection.
      const senders = new Set(db.prepare(`SELECT DISTINCT sender FROM messages WHERE recipient IS NOT NULL
        AND sender!=recipient AND trust_level!='untrusted_artifact' AND ${visible()}`).all({ me: OWNER }).map(r => r.sender));
      const enabled = a => ['automatic','queued'].includes(a.ownerRoute.status);
      return { agents, setup: { answered: hasExchange(db), auto: agents.some(enabled),
        connected: agents.filter(a => enabled(a) || a.peerListeners.length || senders.has(a.name)).length } };
    }
    if (path === '/api/attention') return { checks:workOverview(db,boardWork), tasks: listTasks(db, OWNER, { state: 'input_required', limit: 100 }), ...spots(db, OWNER) };
    const thread = /^\/api\/threads\/(\d{1,15})$/.exec(path)?.[1];
    if (thread) {
      const { thread: about, messages } = readThread(db, OWNER, Number(thread));
      const link = db.prepare('SELECT id FROM work WHERE id=?').get(Number(thread));
      return { ...(link && workCall(db,boardWork,'work_status',link)), thread: about, messages: withReceipts(db, messages), tasks: listTasks(db, OWNER, { threadId: Number(thread), limit: 100 }) };
    }
    throw new MeshError('not_found', 'Not found');
  };
  /** proven: the owner signed in with a passkey. */
  const write = async (path, input, proven) => {
    if (Object.hasOwn(signInInputs, path)) return owner.act(path, input, proven);
    if (path === '/api/actions/refresh') return actions(true);
    if (path === '/api/ask') return sendAsk(db, { ...boardWork, proven, sentVia: 'board' }, input);
    if (path === '/api/work') return workCall(db,{ ...boardWork, proven },'work_'+input.operation,input.data);
    if (path === '/api/posts') {
      if (input.re == null && !input.title) throw new MeshError('invalid', 'A new thread needs a title');
      return boardPost(db, { ...input, proven, to: input.to ?? /^@([a-z0-9][a-z0-9-]{0,31})(?![a-z0-9-])/.exec(input.body)?.[1] }); // Starting with "@name" addresses that agent.
    }
    if (path === '/api/pin') { pinThread(db, OWNER, input.id, input.pinned); return { ok: true }; }
    if (path === '/api/kickoff') return kickoff(db, input, proven);
    if (path === '/api/spots/ack') return acknowledge(db, OWNER, input, { proven });
    if (path === '/api/spots/back') return bringBack(db, input.id);
    if (path.startsWith('/api/discover')) {
      if (!discovery) throw new MeshError('invalid', 'This board cannot look for agents');
      if (path === '/api/discover/add') return discovery.add(input.id);
      if (path === '/api/discover/ignore') return discovery.ignore(input.id);
      if (path === '/api/discover/connect') return discovery.connect(input.id);
      const { running, joined, known, left } = await discovery.look({ all: true });
      return { running, joined, known, left };
    }
    if (path === '/api/tasks/respond' && input.proof && input.decision !== 'approve') throw claimInvalid(['proof'], 'Only an approval has a signature');
    if (path === '/api/tasks/respond') return { task: respond(db, OWNER, { id: input.id, expectedRevision: input.revision, reply: input.reply, decision: input.decision, surface: 'board', proven, proof: input.proof && owner.approval(input.proof), origin: origin() }) };
    const { task, kill } = cancel(db, OWNER, { id: input.id, surface: 'board', proven });
    if (kill?.host === host) await reconcile(db, { host });
    return { task };
  };

  const server = createServer(async (req, res) => {
    const inHeaders = headerClaims(req), refuse = (reason, claims = []) => refused(`the board refused ${req.method} ${req.url.split('?')[0].slice(0, 80)}`, reason, [...new Set([...inHeaders, ...claims])]); // Whatever the reason is, such a header is in the log.
    try {
      if (!isLocal(req)) { refuse(`It was sent to "${req.headers.host}", which is not the address of the board`); return res.writeHead(404).end(); }
      const { pathname: path, searchParams } = new URL(req.url, 'http://localhost');
      checkQuery(searchParams);
      if (req.method !== 'POST') { await checkNoBody(req); checkHeaders(req); }
      if (req.method === 'GET' && (path === '/' || path === '/board')) {
        const { html, csp } = path === '/board' ? board : threads;
        return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' }).end(html);
      }
      if (req.method === 'GET') return sendJson(res, 200, await read(path, searchParams, req.headers['x-agentmesh-session']));
      if (req.method !== 'POST' || !Object.hasOwn(inputs, path)) throw new MeshError('not_found', 'Not found');
      // Another website cannot send JSON here without a permission check that this server never grants. Browsers always name the page a post comes
      // from, so a program that posts here by mistake, and would speak as the owner, is refused as well.
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new MeshError('wrong_type', 'Send application/json');
      if (!req.headers.origin) throw new MeshError('forbidden', 'This page speaks for the owner. An agent uses its MCP tools, or "agentmesh send" with AGENTMESH_AGENT set to its own name');
      if (req.headers.origin !== `http://${req.headers.host}`) throw new MeshError('forbidden', 'Cross-origin request refused');
      const input = checkJson(inputs[path], await readBody(req, 65_536)), proven = owner.has(req.headers['x-agentmesh-session']);
      if (!proven && !isFree(path, input) && hasPasskey(db)) throw new MeshError('sign_in', 'Sign in with your passkey, so that the board knows it is you');
      checkHeaders(req); // Everything before this only looks at the request, and everything that the board does comes after it.
      return sendJson(res, 200, await write(path, input, proven));
    } catch (error) {
      if (error instanceof MeshError) { refuse(error.message, error.claims); return sendJson(res, error.status, { error: error.message, code: error.code }); }
      console.error('agentmesh: board request failed:', error);
      if (!res.headersSent) sendJson(res, 500, { error: 'The hub hit an internal error; its log has the details' });
    }
  });
  return listenHere(server, port);
}
