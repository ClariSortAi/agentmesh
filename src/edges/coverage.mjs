import { MeshError } from '../core/db.mjs';

// A route means one directed question, including a handoff. No inference from
// registration, a shared room, timestamps, or the presence of a running model.
export function exchanges(g) {
  const first = g.events[0];
  if (g.type === 'post') {
    return g.events.filter(e => e.kind === 'request' || e.kind === 'handoff').map(request => {
      const answers = g.events.filter(e => e.kind === 'reply' && e.parent === request.k &&
        e.from === request.to && e.to === request.from);
      const received = g.events.find(e => e.kind === 'received' && e.from === request.from &&
        answers.some(a => a.k === e.parent && e.at >= a.at));
      return { request, answers, ...(received && { received }) };
    });
  }
  const request = g.events.findLast(e => e.kind === 'revised') ?? first;
  const events = g.events.slice(g.events.indexOf(request) + 1);
  const answer = events.find(e => e.from === request.to && e.to === request.from &&
    (g.type === 'task' ? e.kind === 'completed' && e.reply && g.state === 'completed' :
      e.kind === 'reply' && e.parent === request.k && ['ready','delivered','verified'].includes(g.state)));
  const after = (step,kind) => events.slice(events.indexOf(step)+1).find(e =>
    e.kind === kind && e.parent === answer.k && e.from === request.from && e.at >= step.at);
  const received = answer && after(answer,'received');
  const verified = received && g.type === 'work' && g.state === 'verified' && g.sources &&
    after(received,'verified');
  const sources = (g.sources ?? 0) + Number(g.release?.some(e=>e.kind==='published') ?? false);
  return [{ request, answers: answer ? [answer] : [], received, verified, sources: answer ? sources : 0 }];
}

// Only an acknowledged answer to a picked-up direct question completes this
// direction. Elapsed times all start at the sender's request.
function roundTrip(g, request, answers, received) {
  if (g.type !== 'post' || !received || !request.dispatched || !request.picked) return;
  const answer = answers.find(a => a.k === received.parent);
  if (!answer || answer.at < request.picked) return;
  return { key:g.key, request:request.post, answer:answer.post, at:request.at,
    ...(request.transport && { transport:request.transport }),
    wakeMs:request.dispatched-request.at, pickupMs:request.picked-request.at,
    answerMs:answer.at-request.at, confirmedMs:received.at-request.at };
}

const empty = () => ({ requests:0, answered:0, sourced:0, received:0, verified:0 });
export function coverage(view, {expect,hours} = {}) {
  const names = expect?.split(',').map(s=>s.trim());
  if (names && (names.length<2 || names.length>32 || new Set(names).size!==names.length ||
      names.some(n=>!/^[a-z0-9][a-z0-9-]{0,31}$/.test(n) || n==='owner' || n==='agentmesh')))
    throw new MeshError('invalid','Use --expect with 2 to 32 different agent names separated by commas.');
  if (hours!==undefined && (!/^[1-9]\d*$/.test(hours) || Number(hours)>8760))
    throw new MeshError('invalid','Use --hours with a whole number from 1 to 8760.');
  const since = hours ? view.checked-Number(hours)*3600000 : 0;
  const includes = ({from,to,at}) => at>=since && at<=view.checked && to && from!==to &&
    from!=='owner' && to!=='owner' && (!names || names.includes(from) && names.includes(to));
  const routes = new Map(), total = empty(), agents = new Set();
  const gaps = { receiptsOnly:0, awaitingVerification:0, waitingForInput:0 };
  let standalone = 0;
  for (const g of view.items) {
    if (g.type === 'post' && g.events[0].kind === 'reply' && includes(g.events[0])) standalone++;
    for (const { request, answers, sources, received, verified } of exchanges(g)) {
      const { from, to } = request;
      if (!includes(request)) continue;
      if (['call','second-opinion'].includes(g.type) && received && !sources) gaps.receiptsOnly++;
      if (g.type==='work' && received && !verified && sources) gaps.awaitingVerification++;
      if (g.type==='task' && g.state==='input_required') gaps.waitingForInput++;
      agents.add(from);
      agents.add(to);
      const id = from+'>'+to;
      if (!routes.has(id)) routes.set(id, { from, to, ...empty(), examples:{} });
      const row = routes.get(id);
      const trip = roundTrip(g, request, answers, received);
      if (trip && (!row.roundTrip || trip.at > row.roundTrip.at)) row.roundTrip = trip;
      if (g.type==='work' && received && !verified && sources) row.examples.review ??= g.key;
      // The caller can follow each number to an actual conversation. A returned
      // answer is a different observation from the caller receiving or checking it.
      for (const [name, found] of Object.entries({requests:true, answered:answers.length, sourced:sources, received, verified})) {
        if (!found) continue;
        total[name]++;
        row[name]++;
        row.examples[name] ??= g.key;
      }
    }
  }
  let expectation, delivery;
  if (names) {
    const missing = [], unconfirmed = [];
    for (const from of names) for (const to of names) {
      if (from === to) continue;
      const row = routes.get(from+'>'+to);
      if (!row?.verified) missing.push({ from,to });
      if (!row?.roundTrip) unconfirmed.push({ from,to });
    }
    const required = names.length*(names.length-1);
    expectation = { agents:names, required, verified:required-missing.length, missing };
    delivery = { required, confirmed:required-unconfirmed.length, missing:unconfirmed };
  }
  return { checked:view.checked, ...(hours && {since}), truncated:view.truncated, standalone, total, gaps,
    ...(expectation && {expect:expectation, delivery}),
    agents: [...agents].sort(), routes:[...routes.values()].sort((a,b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)) };
}

export function printCoverage(report, { roundTrips = false } = {}) {
  const rows = report.routes.map(r => [r.from+' → '+r.to, r.requests, r.answered, r.sourced, r.received, r.verified,
    r.roundTrip ? (r.roundTrip.confirmedMs/1000).toFixed(1)+'s' : '–',
    r.roundTrip?.key || r.examples.verified || r.examples.sourced || r.examples.received || r.examples.answered || r.examples.requests,
    ...(roundTrips ? [r.roundTrip?.transport ?? '–'] : [])]);
  const table = [['Route','Requests','Replies','Sourced','Received','Verified','Round trip','Example',...(roundTrips ? ['Transport'] : [])], ...rows];
  const widths = table[0].map((_,i) => Math.max(...table.map(r => String(r[i]).length)));
  return [report.truncated ? 'Partial history of open rooms and direct calls' : 'Available history of open rooms and direct calls',
    ...(report.since ? ['Requests since '+new Date(report.since).toISOString()] : []),
    ...table.map(r => r.map((v,i) => String(v).padEnd(widths[i])).join('  ').trimEnd()),
    ...(report.expect ? [report.delivery.confirmed+' of '+report.delivery.required+' directions with a confirmed round trip.',
      report.expect.verified+' of '+report.expect.required+' directions with a caller-verified work check.',
      ...(roundTrips ? report.delivery.missing.map(r=>'No confirmed round trip for '+r.from+' → '+r.to)
        : report.expect.missing.map(r=>'No verified check for '+r.from+' → '+r.to))] : []),
    'The latest round trip measures time from request to caller acknowledgment, including automatic pickup and reply.',
    report.standalone+' standalone replies excluded. Direct calls cover up to seven days.',
    report.gaps.receiptsOnly+' direct returns without a source. '+report.gaps.awaitingVerification+' sourced checks awaiting verification.',
    'A source is an attachment or statement. Only a check by its caller counts as verified.',
    'Handles identify routes. This report cannot authenticate the app or person behind them.'].join('\n');
}
