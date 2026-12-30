// A trusted local publisher can attach receipts after a worker has returned a patch.
// No transport exposes this function. A receipt grants no ability to run or release.
import { createHash } from 'node:crypto';
import { MeshError, tx } from './db.mjs';
import { SYSTEM } from './scopes.mjs';
import { addEvent } from './tasks.mjs';

const next = new Map([
  [undefined, ['release_checking']],
  ['release_checking', ['preview_ready', 'release_blocked']],
  ['preview_ready', ['publishing', 'release_blocked']],
  ['publishing', ['published', 'release_unconfirmed']],
  ['release_unconfirmed', ['published']],
]);

function requireReceipt(value) {
  if (!value) throw new MeshError('conflict', 'Release receipt does not match the completed task, artifact or release step');
}

function patchHash(json) {
  const artifacts = JSON.parse(json || '[]');
  requireReceipt(Array.isArray(artifacts) && artifacts.length === 1);
  const patch = artifacts[0];
  requireReceipt(['changes.diff','changes.diff.base64'].includes(patch?.name) && typeof patch.text === 'string' && patch.text);
  const encoded = patch.name.endsWith('.base64');
  const bytes = Buffer.from(patch.text, encoded ? 'base64' : 'utf8');
  requireReceipt(bytes.length && (!encoded || bytes.toString('base64') === patch.text));
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The publisher verifies the provider and destination before reporting 'published'.
 * Supply a digest of that final receipt. Neither the payload nor the destination
 * travels in the public projection. The worker's result and revision stay intact.
 */
export function reportRelease(db, { id, revision, artifact, kind, commit, receipt }) {
  return tx(db, () => {
    requireReceipt(Number.isSafeInteger(revision) && revision > 0);
    const task = db.prepare("SELECT artifacts_json FROM tasks WHERE id=? AND revision=? AND state='completed' AND target_mode='worktree'").get(id, revision);
    requireReceipt(task && patchHash(task.artifacts_json) === artifact);
    const prior = db.prepare("SELECT kind,payload_json FROM task_events WHERE task_id=? AND actor=? AND surface='release' ORDER BY id DESC LIMIT 1").get(id, SYSTEM);
    const previous = prior && JSON.parse(prior.payload_json);
    if (prior) requireReceipt(previous && Object.hasOwn(previous, 'artifact'));
    if (previous) requireReceipt(previous.revision === revision && previous.artifact === artifact);
    if (['preview_ready','publishing','published','release_unconfirmed'].includes(kind))
      requireReceipt(typeof commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit));
    else requireReceipt(commit === undefined);
    if (previous?.commit && kind !== 'release_blocked') requireReceipt(previous.commit === commit);
    if (kind === 'published') requireReceipt(typeof receipt === 'string' && /^[a-f0-9]{64}$/.test(receipt));
    else requireReceipt(receipt === undefined);
    const facts = { revision, artifact, commit, receipt };
    if (prior && prior.kind === kind && prior.payload_json === JSON.stringify(facts)) return false;
    requireReceipt(next.get(prior?.kind)?.includes(kind));
    addEvent(db, id, kind, SYSTEM, facts, 'release');
    db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(Date.now(), id);
    return true;
  });
}
