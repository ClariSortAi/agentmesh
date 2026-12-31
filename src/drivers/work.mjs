// Adapt a deliberately requested fresh check to the existing read-only driver.
// The agent sees one request. Its response cannot mention another agent into action.
import { tx } from '../core/db.mjs';
import { claimWake, endWake, MAX_HOPS } from '../core/forum.mjs';
import { canSee, maxTier } from '../core/scopes.mjs';
import { updateWork } from '../core/work.mjs';
import { taskPrompt } from './interface.mjs';

const minutes = 15;
const actor = w => ({ me:w.target, kind:'worker', worker:w.id });
const active = (db, w) => !!db.prepare("SELECT 1 FROM work WHERE id=? AND revision=? AND state='accepted'").get(w.id,w.revision);

export function workerBeat(db, name, enabled, confined, replyConfined = false, repliesOnly = false) {
  const at = Date.now();
  if (enabled) db.prepare('INSERT OR REPLACE INTO work_workers(agent,at,confined,reply_confined,replies_only) VALUES(?,?,?,?,?)')
    .run(name,at,Number(!!confined),Number(!!replyConfined),Number(!!repliesOnly));
  else db.prepare('DELETE FROM work_workers WHERE agent=?').run(name);
  if (repliesOnly) return enabled ? at : null;
  // An abrupt exit is ambiguous. Never silently run it again on recovery.
  for (const w of db.prepare("SELECT * FROM work WHERE mode='worker' AND target=? AND state='accepted' AND updated<?").all(name, Date.now()-(minutes+2)*60000))
    if (canSee(db, name, w.community)) fail(db, w, 'The worker stopped reporting. Check the result before retrying.');
  return enabled ? at : null;
}

function fail(db, w, note) {
  tx(db, () => {
    if (!active(db,w) || !canSee(db,w.target,w.community)) return;
    updateWork(db, actor(w), { id:w.id, expected_revision:w.revision, action:'fail', note });
  });
}

export function claimCheck(db, name, driver) {
  const pending = db.prepare(`SELECT w.*,m.hops FROM work w JOIN messages m ON m.id=w.id WHERE w.mode='worker'
    AND w.state='open' AND w.target=? AND w.updated>? AND m.hops<? ORDER BY w.updated,w.id`).all(name,Date.now()-86400000,MAX_HOPS);
  if (!pending.length) return null;
  return tx(db, () => {
    for (const w of pending) {
      if (!db.prepare("SELECT 1 FROM work WHERE id=? AND state='open' AND revision=?").get(w.id,w.revision)) continue;
      if (!canSee(db, name, w.community) || !canSee(db, w.requester, w.community)) continue;
      if (!driver.confined && (w.parent || maxTier(db,w.requester) === 0)) continue;
      const wake = claimWake(db, name, { hops:w.hops+1, runMs:minutes*60000 });
      if (!wake) return null;
      const { work } = updateWork(db, actor(w), { id:w.id, expected_revision:w.revision, action:'accept' });
      return { work, wake };
    }
    return null;
  });
}

// A standalone consultation has no project or continuation. Keep it distinct from resumable tasks and direct mail.
export function consultationTask(harness, w, wake) {
  const task = { id:'check-'+wake, target:w.target, requester:w.requester, action_tier:0, target_mode:'fresh', workspace:null,
    community:w.community, trust_level:w.trust, input_prompt:JSON.stringify({ question:w.question, version:w.version, criterion:w.criterion, latest_instructions:w.instructions }) };
  if (harness === 'codex') task.ephemeral = true;
  task.prompt = taskPrompt(task) + '\nThis is a consultation. Never perform an external action. Include a final line beginning EVIDENCE: with a source or observation only if you have one. Identify missing evidence honestly.';
  return task;
}

export async function runCheck(db, agent, { work:w, wake }, supervise) {
  const who = actor(w), task = consultationTask(agent.driver.harness, w, wake);
  const wanted = () => active(db,w) && canSee(db,w.target,w.community) && canSee(db,w.requester,w.community)
    && (agent.driver.confined || !w.parent && maxTier(db,w.requester)>0);
  try {
    const run = await agent.driver.start(task);
    const result = await supervise(agent,task,run.done,{ minutes,wanted });
    if (!wanted()) return;
    const text = (result.summary || '').trim(), match = /(?:^|\n)EVIDENCE:\s*([^\n]+)$/i.exec(text);
    if (!result.ok || result.question || !text || text === 'NO_REPLY') {
      fail(db,w,'The worker could not complete this check. Review the question or choose another recipient.');
      return;
    }
    const summary = match ? text.slice(0,match.index).trim() : text;
    updateWork(db,who,{ id:w.id, expected_revision:w.revision, action:'answer',
      note:(summary||text).slice(0,6000), evidence:match?.[1].trim().slice(0,2400) || undefined });
  } catch (error) {
    if (active(db,w) && canSee(db,w.target,w.community)) fail(db,w,'The worker could not finish this check.');
    if (error.code !== 'conflict') console.error('agentmesh: a fresh check could not finish for '+w.target);
  } finally { endWake(db,wake); }
}
