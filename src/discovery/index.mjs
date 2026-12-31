// Keeps the board in step with the agents that run on this computer.
import { hostname } from 'node:os';
import { MeshError, tx } from '../core/db.mjs';
import { addFound, ignoreFound, retireStopped, rosterView, syncRoster } from '../core/roster.mjs';
import { isOpen } from '../core/scopes.mjs';
import { installedPrograms, isTemporary, olderMcp, recipeOf } from './connect.mjs';
import { lineOf } from './harnesses.mjs';
import { signatures } from './signatures.mjs';
import { scan } from './scan.mjs';

const UNDO = Symbol('undo');

/**
 * config and sensors are the owner's. tokens: names of agents on other machines, which no process here can speak for.
 * self: the path of the agentmesh command, for the settings of the agents that get connected.
 * Returns { look, preview, add, ignore, view, details, connects, connect, nameOf, startedBy, start }. Only one look runs at a time, and one that fails changes nothing.
 */
export function discovery(db, { config, sensors = [], tokens = [], look: search = scan, host = hostname(), home = null, self = null, installed = installedPrograms }) {
  const { auto, every, join_after: joinAfter, retire_after: after, names, harnesses, ignore: skip } = config.discovery, configured = Object.entries(config.agents);
  const known = new Set([...configured.map(([name]) => name), ...Object.keys(config.folders), ...tokens]), keep = new Set([...configured.filter(([, a]) => a.driver || a.keep).map(([name]) => name), ...Object.keys(config.folders), ...tokens]);
  if (config.grokBot) { known.add('grok-bot'); keep.add('grok-bot'); }
  const options = { host, joinAfter, every, reserved: new Set([...known, ...config.communities.flatMap(c => c.members ?? [])]) }, programs = signatures(home), find = more => search({ known: programs, sensors, isOpen: room => isOpen(db, room), names, harnesses, ignore: skip, ...more });
  let queue = Promise.resolve();
  const next = job => { const turn = queue.then(job); queue = Promise.allSettled([turn]); return turn; }; // The caller gets an error. The next one in line goes ahead.
  const apply = ({ agents }, more) => { const result = syncRoster(db, agents, { ...options, auto, ...more }), left = retireStopped(db, { after, keep, known }); return { running: agents.length, ...result, left }; };

  const look = more => next(async () => apply(await find(), more));
  return {
    look,
    /** What look({ all: true }) would do. Nothing is saved. */
    preview: ({ checkMcp = false } = {}) => next(async () => {
      const seen = await find();
      let result;
      try { tx(db, () => { result = { ...apply(seen, { all: true }), ...details(db) }; throw UNDO; }); } catch (error) { if (error !== UNDO) throw error; }
      if (checkMcp) result.olderMcp = olderMcp(self, seen);
      return result;
    }),
    add: id => next(async () => addFound(db, id, { found: (await find()).agents, ...options })),
    ignore: id => next(() => ignoreFound(db, id)),
    view: () => rosterView(db, { joinAfter, auto }),
    details: () => details(db),
    /** Whether AgentMesh can give this program its tools by itself. */
    connects: harness => Boolean(self && !isTemporary(self) && recipeOf(harness, programs)),
    /** Adds the AgentMesh tools to the settings of a program that was found: { label, already }. This can take a while, so nothing waits for it. */
    async connect(id) {
      const row = db.prepare('SELECT name, harness, label FROM discovered WHERE id = ? AND gone IS NULL').get(id);
      if (!row) throw new MeshError('not_found', 'That program is no longer running');
      if (!self || isTemporary(self)) throw new MeshError('invalid', 'This copy of AgentMesh is temporary, so no agent can keep using it. Run "agentmesh up" and let it install itself first');
      const [program] = await installed(self, { list: programs, only: row.harness }), steps = `"agentmesh connect ${row.name ?? '<name>'}" shows how to do it yourself`;
      if (!program) throw new MeshError('invalid', `AgentMesh cannot set up ${row.label} by itself. ${steps}`);
      if (!program.connected) try { await program.connect(); } catch (error) {
        const reason = (error.stderr || error.message).trim().split('\n').at(-1);
        console.error(`agentmesh: could not connect ${program.label}: ${reason}`);
        throw new MeshError('invalid', `${program.label} did not take it: ${reason}. ${steps}`);
      }
      return { label: program.label, already: program.connected };
    },
    /** The name of the agent that started process `pid`. It joins at once, because it has just shown that it is here. Null when nobody can tell, or not yet unless `now` is set. */
    nameOf: (pid, { now = false } = {}) => next(async () => {
      const seen = await find(), line = lineOf(seen.processes, pid).map(p => p.pid), me = seen.agents.filter(a => line.includes(a.pid)).sort((a, b) => line.indexOf(a.pid) - line.indexOf(b.pid))[0];
      if (!me || me.early && !now) return null;
      syncRoster(db, seen.agents, { ...options, auto, only: me.pid });
      return db.prepare('SELECT name FROM discovered WHERE pid = ? AND gone IS NULL').get(me.pid)?.name ?? null;
    }),
    /** The program that a process was started by, when it is or may be an agent. Null for a terminal that a person opened. An agent that the owner keeps off the board counts too. */
    startedBy: pid => next(async () => { const seen = await find({ ignore: [] }), line = new Set(lineOf(seen.processes, pid).map(p => p.pid)); return seen.agents.find(a => line.has(a.pid))?.label ?? null; }),
    /** Looks now and then at every interval, until the function it returns is called. */
    start() {
      if (!auto) return async () => {};
      let timer, ended = false;
      const turn = async () => {
        try { await look(); } catch (error) { console.error('agentmesh: could not look for agents; trying again later:', error.message); }
        if (!ended) timer = setTimeout(turn, every);
      };
      const first = turn();
      return async () => { ended = true; clearTimeout(timer); await Promise.allSettled([first, queue]); };
    },
  };
}

/** Everything that runs here, for the command line. */
function details(db) {
  return { agents: db.prepare(`SELECT d.*, r.agent AS away FROM discovered d LEFT JOIN retired r ON r.agent = d.name WHERE d.gone IS NULL ORDER BY d.name IS NULL, d.name`).all()
    .map(d => ({ name: d.away ? null : d.name, program: d.label, project: d.place, private: Boolean(d.hidden), since: new Date(d.started).toISOString(), sure: Boolean(d.sure), why: d.why, ignored: Boolean(d.ignored) })) };
}
