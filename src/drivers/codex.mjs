// Runs Codex headless. Its sandbox limits writing but not reading, so this driver is not confined. Tiers 0 and 1 leave out the user's own
// settings: they may turn the sandbox off, and they bring MCP servers that can reach outside.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { findCommand } from '../core/process.mjs';
import { Refused, assertSession, cliDriver, cliOutput, loginReady, replyPrompt, taskPrompt, temporaryTurn } from './interface.mjs';

const run = promisify(execFile);

// Regular Codex tasks stay unconfined. Both native sessions and fresh mail turns use this narrower profile.
// A generic read-only sandbox can read the machine. Grant read solely in a new empty directory.
const config = (key, value) => ['--config', `${key}=${JSON.stringify(value)}`];
export const disabledForMail = ['shell_tool', 'unified_exec', 'view_image', 'browser_use', 'browser_use_external', 'computer_use', 'apps',
  'remote_plugin', 'plugins', 'hooks', 'memories', 'goals', 'multi_agent', 'multi_agent_v2', 'image_generation',
  'skill_search', 'tool_suggest', 'shell_snapshot', 'in_app_browser', 'in_app_local_automation'];
const windows = process.platform === 'win32' ? config('windows.sandbox', 'unelevated') : [];
export const codexMailFlags = profile => [
  ...disabledForMail.flatMap(name => ['--disable', name]), ...config('default_permissions', profile),
  '--config', `permissions.${profile}.filesystem={":workspace_roots"="read"}`, ...config(`permissions.${profile}.network.enabled`, false),
  ...config('approval_policy', 'never'), ...config('web_search', 'disabled'), ...config('project_doc_max_bytes', 0),
  ...config('skills.include_instructions', false), ...config('include_environment_context', false), ...windows];
const temporary = ['--ephemeral', ...config('history.persistence', 'none')];
const replyLimits = ['--strict-config', '--ignore-user-config', '--ignore-rules', ...codexMailFlags('agentmesh')];
const hasSwitches = command => command?.slice(1).some(arg => arg.startsWith('-'));

/** Reject older or unrecognized clients without trying a less restrictive flag set. */
export async function codexReplyAvailable(command = ['codex'], version) {
  if (hasSwitches(command)) return false; // No operator-supplied switches in the reply profile.
  try {
    const found = /^codex-cli 0\.(\d+)\.\d+$/.exec((version ?? await cliOutput(command, ['--version'])).trim());
    return !!found && Number(found[1]) >= 165;
  } catch { return false; }
}

function reader(progress, isolated, ephemeral) {
  let text = '', failure = '', sessionId, unsafe = false;
  return {
    line(line) {
      if (!line.startsWith('{')) return;
      let event;
      try { event = JSON.parse(line); } catch (error) { return console.error(`agentmesh: skipped an unreadable line from Codex: ${error.message}`); }
      if (isolated && event.item && !['agent_message', 'reasoning', 'error'].includes(event.item.type)) unsafe = true;
      if (event?.type === 'item.completed' && event.item?.type === 'file_change' &&
          event.item.status === 'completed' && Array.isArray(event.item.changes) && event.item.changes.length) progress?.('file_edited');
      if (event.type === 'thread.started' && !ephemeral) sessionId = event.thread_id;
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string' && event.item.text.trim()) text = event.item.text;
      if (event.type === 'turn.completed') failure = ''; // An earlier error was one that Codex recovered from.
      if (event.type === 'turn.failed' || event.type === 'error') failure = event.error?.message ?? event.message ?? 'Codex reported an error';
    },
    end: code => unsafe ? { ok: false, text: 'Unexpected tool activity in an automatic reply' }
      : { ok: code === 0 && !failure && Boolean(text), text: failure || text, sessionId },
  };
}

export function codexPlan(settings, task, session, reply) {
  const mail = task.replyOnly === true, ephemeral = temporaryTurn(task, session, reply);
  if ((Object.hasOwn(task, 'replyOnly') && !mail) || (ephemeral && hasSwitches(settings.command)))
    throw new Refused('Temporary Codex turns require the built-in execution settings');
  const limits = mail ? replyLimits : task.action_tier === 2 ? [] : ['--ignore-user-config', ...(ephemeral ? ['--disable', 'memories'] : []),
    ...config('sandbox_mode', task.action_tier === 1 ? 'workspace-write' : 'read-only'), ...config('approval_policy', 'never'), ...windows];
  return { reader: reader(task.progress, mail, ephemeral), input: reply ? replyPrompt(task, reply) : taskPrompt(task),
    args: ['exec', ...(session ? ['resume'] : []), '--json', '--skip-git-repo-check', ...(settings.model ? ['--model', settings.model] : []),
      ...(ephemeral ? temporary : []), ...limits, ...(session ? [session] : []), '-'] };
}

export function codex({ settings, home }) {
  const command = settings.command ?? ['codex'];
  return {
    replyAvailable: version => codexReplyAvailable(command, version),
    signedIn: () => loginReady(command, 'codex', ['login', 'status']),
    ...cliDriver({
      harness: 'codex', confined: false, home, command,
      plan: (task, session, reply) => codexPlan(settings, task, session, reply),
    }),
    /** Tells an open session that a message waits for it. Codex exits normally even when it cannot reach the session. */
    async nudge(task, text) {
      if (!task.session_id) return;
      const [file, ...rest] = command.length > 1 ? command : findCommand(command[0]);
      const { stdout, stderr } = await run(file, [...rest, 'queue', '--thread', assertSession(task.session_id), '--resume', '--message', text], { windowsHide: true, timeout: 60_000 });
      if (/could not resume/i.test(stdout + stderr)) throw new Error('That Codex session is not open');
    },
  };
}
