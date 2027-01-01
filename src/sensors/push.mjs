// For a machine that has joined a hub elsewhere: runs its own sensors and sends the results there. Nothing is stored here.
import { checkHubUrl } from '../protocols/remote.mjs';
import { MAX_META } from '../protocols/rest.mjs';
import { breaches, repeat } from './runner.mjs';

const HUB_ONLY = ['alerts', 'witness', 'fix', 'workspace', 'on_x_draft']; // These decide what the hub does, and a peer has no say in that.

/** Which agent each sensor reports as. A machine can hold tokens for several, such as one for Codex and one for Claude Code. */
export function assignSensors({ agent, tokens }, sensors) {
  const usable = [], refused = [];
  for (const sensor of sensors) {
    const name = sensor.agent ?? agent, extra = HUB_ONLY.filter(key => sensor[key] !== undefined);
    if (!Object.hasOwn(tokens, name)) refused.push({ name: sensor.name, message: `this machine has no token for "${name}"; it has ${Object.keys(tokens).join(', ')}` });
    else if (extra.length) refused.push({ name: sensor.name, message: `${extra.join(', ')} can only be used on the hub's own machine` });
    else usable.push({ ...sensor, agent: name });
  }
  return { usable, refused };
}

/** The hub refuses details that are too long for a card. The report itself still arrives. */
function fitting(sensor, meta = {}) {
  if (JSON.stringify(meta).length <= MAX_META) return meta;
  console.error(`agentmesh: the details from sensor ${sensor.name} are too long, so they were left out`);
  return {};
}

/** Titles, steps and goals that are not meant for other agents stay on this machine. */
const shown = sessions => sessions && { sessions: sessions.map(session => Object.fromEntries(Object.entries(session).filter(([key]) => !key.startsWith('private_')))) };

/** The reports for one result: the sensor's own community first, then one for each community its rules lead to. */
export function reportsOf(sensor, result) {
  const { routes = [], ...own } = result, wrong = breaches(sensor, own).filter(rule => rule.breach).map(rule => rule.breach), shared = { sensor: sensor.name, every: `${Math.round(sensor.every / 1000)}s`, post: sensor.post };
  if (own.error) return [{ ...shared, community: sensor.community, ok: false, summary: 'The check could not run; the log on its machine has the details' }];
  const failed = wrong.filter(text => own.ok || text !== (sensor.message ?? 'The check reports a problem'));
  return [{ ...shared, community: sensor.community, ok: !wrong.length, summary: [...failed, own.summary].filter(Boolean).join('. ').slice(0, 4000), meta: fitting(sensor, own.meta), ...shown(own.sessions), ...(own.key && { key: `${own.key} ${wrong.length}` }) },
    ...routes.map(({ community, ok, summary, meta, key, sessions }) => ({ ...shared, community, ok, summary: summary.slice(0, 4000), meta: fitting(sensor, meta), ...shown(sessions), key }))];
}

export async function sendPulse({ url, token, agent }, report, signal) {
  const response = await fetch(new URL(`/v1/agents/${agent}/pulse`, checkHubUrl(url)), { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(report), redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]) });
  const answer = await response.text();
  if (!response.ok) throw new Error(response.status === 401 ? 'the hub refused this token' : `the hub answered ${response.status}: ${answer.slice(0, 300)}`);
  return JSON.parse(answer);
}

/** Sends every result. A report that cannot be delivered is dropped, because the next one replaces it. */
export function startPushing({ url, tokens }, sensors) {
  checkHubUrl(url);
  return repeat(sensors, async (sensor, result, signal) => {
    for (const report of reportsOf(sensor, result)) {
      try { await sendPulse({ url, token: tokens[sensor.agent], agent: sensor.agent }, report, signal); } catch (error) {
        if (!signal?.aborted) console.error(`agentmesh: the report of sensor ${sensor.name} for "${report.community}" was not delivered: ${error.cause?.code ?? error.message}`);
      }
    }
  });
}
