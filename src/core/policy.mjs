// The three action tiers: 0 observes, 1 changes local things that can be undone, 2 reaches outside or destroys.
import { existsSync, realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { MeshError } from './db.mjs';

const styleOf = path => /^[a-z]:[\\/]/i.test(path) ? win32 : posix;

/** One canonical spelling per folder, for comparing and locking. Accepts paths from another machine's operating system. */
export function workspaceKey(path) {
  // Network paths are refused before touching the disk: merely looking one up can send this user's credentials to that server.
  if (typeof path !== 'string' || /^[\\/]{2}/.test(path)) throw new MeshError('invalid', 'Workspace cannot be a network path');
  const style = styleOf(path);
  if (!style.isAbsolute(path)) throw new MeshError('invalid', 'Workspace must be an absolute path');
  const native = (style === win32) === (process.platform === 'win32');
  const real = style.normalize(native && existsSync(path) ? realpathSync.native(path) : path); // Follow links, so one cannot point out of an allowed repo.
  const trimmed = real.length > style.parse(real).root.length ? real.replace(/[\\/]+$/, '') : real;
  return style === win32 ? trimmed.toLowerCase() : trimmed;
}

/** True when child is parent or lies inside it. Both must come from workspaceKey. */
export function contains(parent, child) {
  const style = styleOf(parent);
  if (style !== styleOf(child)) return false;
  const relative = style.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${style.sep}`) && !style.isAbsolute(relative));
}

/**
 * Decides whether a requested task may run: 'allow', 'ask' (pause for the owner) or 'deny'.
 * repos: [{ path, community? }]. A repo with a community is only usable by tasks in that community.
 */
export function evaluate({ tier, limit, workspace = null, community, repos = [] }) {
  if (tier > limit) return { verdict: 'deny', reason: `This task is tier ${tier}, but your limit is tier ${limit}` };
  const folder = workspace && workspaceKey(workspace);
  const listed = folder ? repos.map(r => ({ ...r, key: workspaceKey(r.path) })) : [];
  const repo = listed.filter(r => contains(r.key, folder)).sort((a, b) => b.key.length - a.key.length)[0]; // The closest match wins.
  if (repo?.community && repo.community !== community) return { verdict: 'deny', reason: 'That workspace is not available from this community' };
  if (tier === 2) return { verdict: 'ask', reason: 'Tier 2 work always needs approval' };
  if (folder && !repo) return { verdict: 'ask', reason: 'That workspace is not on the allowed list' };
  if (listed.some(r => r.community && r.community !== community && contains(folder, r.key))) return { verdict: 'ask', reason: 'That workspace includes a repository kept to another community' };
  if (tier === 1 && !folder) return { verdict: 'ask', reason: 'Tier 1 work needs a workspace on the allowed list' };
  return { verdict: 'allow', reason: '' };
}
