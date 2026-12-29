// Keeps the board in step with the agents that run on this computer.
import { hostname } from 'node:os';
import { tx } from '../core/db.mjs';
import { addFound, ignoreFound, retireStopped, rosterView, syncRoster } from '../core/roster.mjs';
import { isOpen } from '../core/scopes.mjs';
import { lineOf } from './harnesses.mjs';
import { scan } from './scan.mjs';

const UNDO = Symbol('undo');

/**
 * config and sensors are the owner's. tokens: names of agents on other machines, which no process here can speak for.
 * Returns { look, preview, add, ignore, view, details, nameOf, startedBy, start }. Only one look runs at a time, and one that fails changes nothing.
 */
export function discovery(db, { config, sensors = [], tokens = [], look: search = scan, host = hostname() }) {
  const { auto, every, join_after: joinAfter, retire_after: after, names, harnesses, ignore: skip } = config.discovery, configured = Object.entries(config.agents);
  const known = new Set([...configured.map(([name]) => name), ...Object.keys(config.folders), ...tokens]), keep = new Set([...configured.filter(([, a]) => a.driver || a.keep).map(([name]) => name), ...Object.keys(config.folders), ...tokens]);
  const options = { host, joinAfter, every, reserved: known }, find = () => search({ sensors, isOpen: room => isOpen(db, room), names, harnesses, ignore: skip });
  let queue = Promise.resolve();
  const next = job => { const turn = queue.then(job); queue = Promise.allSettled([turn]); return turn; }; // The caller gets an error. The next one in line goes ahead.
  const apply = ({ agents }, more) => { const result = syncRoster(db, agents, { ...options, auto, ...more }), left = retireStopped(db, { after, keep, known }); return { running: agents.length, ...result, left }; };

  const look = more => next(async () => apply(await find(), more));
  return {
    look,
    /** What look({ all: true }) would do. Nothing is saved. */
    preview: () => next(async () => {
      const seen = await find();
      let result;
      try { tx(db, () => { result = { ...apply(seen, { all: true }), ...details(db) }; throw UNDO; }); } catch (error) { if (error !== UNDO) throw error; }
      return result;
    }),
    add: id => next(async () => addFound(db, id, { found: (await find()).agents, ...options })),
    ignore: id => next(() => ignoreFound(db, id)),
    view: () => rosterView(db, { joinAfter, auto }),
    details: () => details(db),
    /** The name of the agent that started process `pid`. It joins at once, because it has just shown that it is here. Null when nobody can tell, or not yet unless `now` is set. */
    nameOf: (pid, { now = false } = {}) => next(async () => {
      const seen = await find(), line = lineOf(seen.processes, pid).map(p => p.pid), me = seen.agents.filter(a => line.includes(a.pid)).sort((a, b) => line.indexOf(a.pid) - line.indexOf(b.pid))[0];
      if (!me || me.early && !now) return null;
      syncRoster(db, seen.agents, { ...options, auto, only: me.pid });
      return db.prepare('SELECT name FROM discovered WHERE pid = ? AND gone IS NULL').get(me.pid)?.name ?? null;
    }),
    /** The program that a process was started by, when it is or may be an agent. Null for a terminal that a person opened. */
    startedBy: pid => next(async () => { const seen = await find(), line = new Set(lineOf(seen.processes, pid).map(p => p.pid)); return seen.agents.find(a => line.has(a.pid))?.label ?? null; }),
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
    .map(d => ({ name: d.away ? null : d.name, program: d.label, project: d.place, private: Boolean(d.hidden), since: new Date(d.started).toISOString(), sure: Boolean(d.sure), ignored: Boolean(d.ignored) })) };
}
