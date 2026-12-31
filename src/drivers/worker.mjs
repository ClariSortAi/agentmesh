// Runs queued tasks with the agents on this machine, one at a time per agent, and answers mail for the agents that opted in.
import { hostname } from 'node:os';
import { MeshError, tx } from '../core/db.mjs';
import { MAX_BODY, hasMailAnswer, markMail, readThread, returnMail } from '../core/forum.mjs';
import { processStamp } from '../core/process.mjs';
import { claimMail, expireMail, finishMail } from '../core/routing.mjs';
import { OWNER, SYSTEM, canSee, maxTier } from '../core/scopes.mjs';
import { LEASE_MS, announce, attachWorker, claim, finish, getTask, isHeld, pause, processEnded, reap, renewLease, reportProgress, taskRequest } from '../core/tasks.mjs';
import { claudeCode } from './claude-code.mjs';
import { codex } from './codex.mjs';
import { genericCli } from './generic-cli.mjs';
import { antigravityReply } from './native-antigravity.mjs';
import { hermesReply } from './native-hermes.mjs';
import { piReply } from './native-pi.mjs';
import { Blocked, Refused, mailPrompt, readAnswer } from './interface.mjs';
import { remoteA2a } from './remote-a2a.mjs';
import { pushWork } from '../core/work-notices.mjs';
import { nativeKey } from '../core/work-routes.mjs';
import { claimCheck, runCheck, workerBeat } from './work.mjs';

const MAIL_MINUTES = 15;

/** Preserve the exact request and its author even if later chatter fills the context window. */
export function mailContext(messages, requestId) {
  const byId = new Map(messages.map(m => [m.id, m]));
  const selected = new Map();
  let remaining = 24_000;
  function add(m) {
    if (!m || selected.has(m.id) || selected.size >= 30) return;
    const block = `#${m.id} ${m.from} (${m.trust}): ${m.body}`;
    const cost = block.length + (selected.size ? 2 : 0);
    if (cost > remaining) return;
    remaining -= cost;
    selected.set(m.id, block);
  }
  const request = byId.get(requestId);
  if (!request) throw new Error('Missing addressed message in its thread');
  add(request);
  add(byId.get(request.re));
  add(byId.get(request.thread));
  for (let i = messages.length - 1; i >= 0 && selected.size < 30; i--) add(messages[i]);
  return messages.filter(m => selected.has(m.id)).map(m => selected.get(m.id)).join('\n\n');
}

/** Builds the driver for every agent that has one: { name: { driver, settings } }. */
export function loadDrivers(config, { home, tokens = {}, isRestricted, configDir } = {}) {
  const make = { 'claude-code': claudeCode, codex, 'native-pi': piReply, 'native-hermes': hermesReply,
    'native-antigravity': antigravityReply,
    'remote-a2a': o => remoteA2a({ ...o, url: config.peers[o.settings.peer].url, token: tokens[o.settings.peer], isRestricted }) };
  return Object.fromEntries(Object.entries(config.agents).filter(([, s]) => s.driver).map(([agent, settings]) => {
    const build = Object.hasOwn(make, settings.driver) ? make[settings.driver] : o => genericCli({ ...o, name: settings.driver });
    const driver = build({ name: agent, settings, home, configDir });
    if (!settings.replyDriver) return [agent, { settings, driver }];
    // Task starts/resumes still use the configured project driver. Mail can never fall back to it.
    const reply = antigravityReply({ home, settings: { ...settings, tier: 0, repliesOnly: true } });
    const select = task => Object.hasOwn(task, 'replyOnly') ? reply : driver;
    return [agent, { settings, driver: {
      ...driver, harness: settings.replyDriver,
      replyAvailable: async () => await reply.replyAvailable() && await reply.signedIn(),
      start: task => select(task).start(task), cancel: task => select(task).cancel(task),
    } }];
  }));
}

export function startWorker(db, agents, { host = hostname(), pollMs = 1000, leaseMs = LEASE_MS, healthMs = 10 * 60_000 } = {}) {
  const busy = new Set(), runs = new Set();
  let stopping = false;

  /** Follows a run to its end. Stops it when it is no longer wanted, when it takes too long, or when the worker shuts down. */
  async function supervise({ driver, settings }, task, done, { minutes = settings.minutes, wanted = () => true } = {}) {
    const deadline = Date.now() + minutes * 60_000;
    let halted = null, halting, giveUp;
    const stuck = new Promise(resolve => { giveUp = resolve; });
    const halt = summary => {
      halted = { ok: false, summary, killed: false };
      if (task.stillHeld) task.stillHeld = () => false;
      halting = driver.cancel(task).then(({ killed }) => { halted.killed = killed; if (!killed) console.error(`agentmesh: the process of task ${task.id} did not stop`); }, error => console.error(`agentmesh: stopping task ${task.id} failed:`, error));
      void halting.then(() => setTimeout(giveUp, 5000).unref());
    };
    const timer = setInterval(() => {
      if (halted) return;
      try {
        if (stopping) halt('The worker was stopped before this finished.');
        else if (Date.now() > deadline) halt(`This took longer than ${minutes} minutes and was stopped.`);
        else if (!wanted()) halt('The task was withdrawn.');
      } catch (error) { console.error(`agentmesh: checking task ${task.id} failed; trying again:`, error); }
    }, pollMs);
    try {
      const outcome = await Promise.race([done, stuck]).catch(error => {
        if (!halted) throw error;
        return halted; // Cancellation also invalidates a driver's final lease check.
      });
      await halting; // The process can end before the stop is confirmed.
      return halted ?? outcome;
    } finally { clearInterval(timer); }
  }

  const settle = (task, outcome) => {
    const ticket = { id: task.id, revision: task.revision, sessionId: outcome.sessionId };
    try {
      if (outcome.question) pause(db, { ...ticket, prompt: outcome.question.slice(0, MAX_BODY), kind: outcome.kind });
      else finish(db, { ...ticket, ok: outcome.ok, summary: outcome.summary, note: outcome.note, artifacts: outcome.artifacts });
    } catch (error) {
      if (!(error instanceof MeshError && error.code === 'conflict')) throw error;
      console.error(`agentmesh: task ${task.id} had already moved on, so this run's result was dropped`);
      if (outcome.killed !== false && getTask(db, OWNER, task.id).state === 'canceled') reap(db, task.id); // Otherwise the reconciler keeps trying to stop it.
    }
  };

  /** Multiple open requests can share a thread and a recipient. Only the response to this dispatch counts. */
  function startLive(name, driver, task) {
    const original = taskRequest(db, task);
    if (task.session_id && !['claude-code','codex'].includes(driver.harness))
      throw new Refused('This driver cannot identify a native live session. Use a work_join connection for questions.');
    const required = task.session_id ? nativeKey(driver.harness, task.session_id, host) : null;
    if (!original) throw new Refused('The original request could not be identified. Please send it again.');
    const request = task.reply ? `The answer to your question: ${task.reply}` : `You have a task from ${task.requester}, tier ${task.action_tier}. Read message #${original} in this thread with forum_history. Only act on that request within your permissions.`;
    const viaShell = required && driver.harness==='claude-code';
    const replyVia = viaShell ? ' From this Claude Code session, use its shell with AGENTMESH_AGENT set to your own name and run agentmesh send --re <this message ID> - with your response on stdin. Only the native shell can confirm the current session.' : '';
    const sent = tx(db, () => {
      const id = announce(db, task, { sender: SYSTEM, to: name, body: request+'\n\nReply to this message with the result. To ask something first, start your reply with NEEDS_INPUT:'+replyVia });
      if (required) db.prepare('INSERT INTO message_sessions(post,binding) VALUES(?,?)').run(id,required);
      return id;
    });
    markMail(db, name, sent); // It is meant for the open session, so it must not start a separate run.
    let timer;
    const done = new Promise((resolve, reject) => {
      timer = setInterval(() => {
        try {
          const reply = db.prepare(`SELECT id, body FROM messages WHERE thread = ? AND community = ? AND sender = ? AND re = ?
            AND id > ? AND (recipient IS NULL OR recipient = ? OR recipient = ?) AND trust_level != 'untrusted_artifact'
            AND (? IS NULL OR EXISTS(SELECT 1 FROM message_sessions WHERE post=messages.id AND binding=?)) ORDER BY id LIMIT 1`)
            .get(task.thread_id, task.community, name, sent, sent, task.requester, SYSTEM, required, required);
          if (!reply) return;
          const answer = readAnswer(reply.body);
          resolve(answer.question ? answer : { ok: true, summary: answer.summary, note: `Done. The result is in #${reply.id}.` });
        } catch (error) { reject(error); }
      }, pollMs);
      driver.nudge?.(task, `An AgentMesh task waits for you in thread #${task.thread_id}. Read it with forum_history, then reply to message #${sent} with ${viaShell?'agentmesh send --re '+sent+' - in this native shell':'forum_send'}.`).catch(error => resolve({ ok: false, summary: `${error.message}, so nobody could do this task live.` }));
    }).finally(() => clearInterval(timer));
    return { pid: null, done, stop: () => clearInterval(timer) };
  }

  async function work(name, { driver, settings }, task) {
    const ticket = { id: task.id, revision: task.revision }, live = task.target_mode === 'live_only' && driver.harness !== 'remote-a2a';
    const unconfined = `${name} cannot be kept to one folder, so its answer could contain any file on this machine, and ${task.requester} has no tier of its own`;
    if (!live && !driver.confined && ![OWNER, SYSTEM].includes(task.requester) && maxTier(db, task.requester) === 0 && !task.approvals.includes(unconfined)) return settle(task, { question: unconfined, kind: 'approval' });
    let renewed = Date.now(), attached = false, run;
    const wanted = () => {
      if (Date.now() - renewed < leaseMs / 4) return isHeld(db, ticket);
      const held = renewLease(db, { ...ticket, leaseMs });
      if (held) renewed = Date.now();
      return held;
    };
    // Creating a large worktree can take longer than the first lease. Renew
    // while starting too, without granting an abandoned run its claim back.
    const setup = setInterval(() => {
      try { wanted(); } catch { console.error('agentmesh: could not refresh the starting task '+ticket.id); }
    }, Math.max(1, Math.min(pollMs, leaseMs/4)));
    task.stillHeld = () => !stopping && !!db.prepare(
      "SELECT 1 FROM tasks WHERE id=? AND revision=? AND state='working' AND lease_until>?"
    ).get(task.id, task.revision, Date.now());
    try {
      const early = new Set(), seen = new Set();
      task.progress = kind => {
        if (stopping || seen.has(kind)) return;
        if (!attached) { early.add(kind); return; }
        try { if (reportProgress(db, ticket, kind)) seen.add(kind); }
        catch { console.error('agentmesh: could not save task progress for '+ticket.id); }
      };
      run = live ? startLive(name, driver, task) : await (task.started && task.reply ? driver.resume(task, task.reply) : driver.start(task));
      // Listen immediately. A short process can finish while its PID is checked.
      run.done.catch(() => {});
      attached = attachWorker(db, { ...ticket, pid: run.pid, stamp: run.pid && await processStamp(run.pid), sessionId: run.sessionId });
      clearInterval(setup);
      if (!attached) {
        if (!live) await driver.cancel(task);
        return;
      }
      for (const kind of early) task.progress(kind);
      const outcome = await supervise({ driver, settings }, task, run.done.finally(() => processEnded(db, ticket)), { wanted });
      settle(task, outcome);
    } catch (error) {
      if (run && !attached && !live) await driver.cancel(task).catch(() => {});
      if (error instanceof Blocked) return settle(task, { question: error.message, kind: 'blocked' });
      console.error(`agentmesh: task ${task.id} could not run:`, error);
      settle(task, { ok: false, summary: `${name} could not run this task: ${error instanceof Refused || error instanceof MeshError ? error.message : 'the worker\'s log has the details'}.` });
    } finally {
      clearInterval(setup);
      run?.stop?.();
    }
  }

  /** Answers one message. The agent sees that thread only, so nothing from another community can end up in its reply. */
  async function answerMail(name, { driver, settings }, { mail, wakeId }, minutes, replyOnly) {
    const wanted = () => !stopping && db.prepare('SELECT 1 FROM wakes WHERE id=? AND ended IS NULL AND until>?').get(wakeId, Date.now())
      && canSee(db, name, mail.community) && canSee(db, mail.sender, mail.community)
      && (replyOnly || driver.confined || maxTier(db, mail.sender) > 0) && !hasMailAnswer(db, name, mail.id);
    try {
      const { messages } = readThread(db, name, mail.thread);
      const thread = mailContext(messages, mail.id);
      // A native response or withdrawal can arrive during CLI version and account checks. Recheck before spawning.
      const task = { id: `mail-${wakeId}`, target: name, requester: mail.sender, action_tier: 0, target_mode: 'fresh', workspace: null,
        community: mail.community, replyOnly, stillHeld: wanted, input_prompt: '', prompt: mailPrompt(name, mail, thread) };
      const run = await driver.start(task), result = await supervise({ driver, settings }, task, run.done, { minutes, wanted });
      if (!wanted()) return;
      const body = (result.question ?? result.summary ?? '').trim();
      if (!result.ok && !result.question) console.error(`agentmesh: ${name} could not answer message #${mail.id}`);
      else if (body && body !== 'NO_REPLY') returnMail(db, name, mail, body.slice(0, MAX_BODY));
    } catch (error) {
      if (!(error instanceof Refused) || wanted()) console.error(`agentmesh: ${name} could not answer message #${mail.id}:`, error);
    } finally { finishMail(db, name, mail.id, wakeId); }
  }

  const track = promise => { const run = promise.catch(error => console.error('agentmesh: a run ended badly:', error)).finally(() => runs.delete(run)); runs.add(run); return run; };
  const tick = () => {
    for (const [name, agent] of Object.entries(agents)) {
      if (stopping || busy.has(name)) continue;
      try {
        const task = !agent.settings.repliesOnly && claim(db, name, { host, leaseMs });
        if (task) {
          const run = track(work(name, agent, task));
          if (task.target_mode !== 'live_only' || agent.driver.harness === 'remote-a2a') { busy.add(name); run.finally(() => busy.delete(name)); } // Waiting for an open session does not keep the agent from other work.
          continue;
        }
        if (!agent.settings.wake || agent.driver.harness === 'remote-a2a') continue;
        if (!agent.settings.repliesOnly && agent.driver.harness === 'codex' && agent.driver.nudge) {
          const pushed = pushWork(db,{ agent:name, host },(id,text) => agent.driver.nudge({ session_id:id },text));
          if (pushed) { track(pushed); continue; }
        }
        const check = !agent.settings.repliesOnly && claimCheck(db,name,agent.driver);
        if (check) {
          busy.add(name);
          track(runCheck(db,agent,check,supervise)).finally(() => busy.delete(name));
          continue;
        }
        const replyOnly = known[name]?.replyOnly;
        if (checking.has(name) || !known[name]?.ok || agent.driver.replyAvailable && !replyOnly) continue;
        const minutes = Math.min(MAIL_MINUTES, agent.settings.minutes ?? MAIL_MINUTES);
        // Generic CLI drivers are user-named and can share a native harness's name.
        const picked = claimMail(db, name, { harness: replyOnly ? agent.driver.harness : 'worker',
          confined: replyOnly || agent.driver.confined, wakeSince: agent.settings.wakeSince,
          runMs: minutes * 60_000, advertisedAt: advertised.get(name) ?? null });
        if (!picked) continue;
        busy.add(name);
        track(answerMail(name, agent, picked, minutes, replyOnly)).finally(() => busy.delete(name));
      } catch (error) { console.error(`agentmesh: looking for work for ${name} failed; trying again:`, error); }
    }
  };

  const known = Object.create(null), advertised = new Map(), checking = new Set();
  function heartbeat(name, { driver, settings }) {
    if (stopping) return;
    try {
      const at = tx(db, () => {
        db.prepare(`INSERT INTO agent_cards (name, host, harness, skills_json, health, last_heartbeat) VALUES (:name, :host, :harness, :skills, :health, :now)
          ON CONFLICT(name) DO UPDATE SET host = excluded.host, harness = excluded.harness, skills_json = excluded.skills_json, health = excluded.health, last_heartbeat = excluded.last_heartbeat`)
          .run({ name, host, harness: driver.harness, skills: JSON.stringify(settings.skills), health: !known[name] ? 'starting' : known[name].ok ? 'ok' : 'error', now: Date.now() });
        expireMail(db, name);
        return workerBeat(db, name, settings.wake && driver.harness !== 'remote-a2a', driver.confined, known[name]?.replyOnly, settings.repliesOnly);
      });
      if (at !== null) advertised.set(name, at);
      else advertised.delete(name);
    } catch (error) { console.error('agentmesh: could not record the heartbeat:', error); }
  }
  // A slow CLI must not hold up unrelated agents. Advertise each change as soon as its own probes finish.
  async function check(name, agent) {
    if (stopping || checking.has(name)) return;
    checking.add(name);
    const { driver, settings } = agent, previous = known[name];
    try {
      const health = await driver.health();
      if (stopping) return;
      const ok = !!(health.ok && (!settings.wake || !driver.signedIn || await driver.signedIn()));
      if (stopping) return;
      const replyOnly = !!(ok && settings.wake && driver.replyAvailable && await driver.replyAvailable(health.detail));
      known[name] = { ok, replyOnly };
    } catch {
      known[name] = { ok: false, replyOnly: false };
    } finally { checking.delete(name); }
    if (!previous || previous.ok !== known[name].ok || previous.replyOnly !== known[name].replyOnly) heartbeat(name, agent);
  }
  const heartbeatAll = () => { for (const [name, agent] of Object.entries(agents)) heartbeat(name, agent); };
  const checkHealth = () => { for (const [name, agent] of Object.entries(agents)) void check(name, agent); };
  heartbeatAll();
  checkHealth();
  tick();
  const timers = [setInterval(tick, pollMs), setInterval(heartbeatAll, 20_000), setInterval(checkHealth, healthMs)];
  return { async stop() {
    stopping = true;
    timers.forEach(clearInterval);
    for (const [name, at] of advertised) db.prepare('DELETE FROM work_workers WHERE agent=? AND at=?').run(name, at);
    await Promise.all(runs);
  } };
}
