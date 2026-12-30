// Runs Codex headless. Its sandbox limits writing but not reading, so this driver is not confined. Tiers 0 and 1 leave out the user's own
// settings: they may turn the sandbox off, and they bring MCP servers that can reach outside.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { findCommand } from '../core/process.mjs';
import { assertSession, cliDriver, replyPrompt, taskPrompt } from './interface.mjs';

const run = promisify(execFile);

function reader(progress) {
  let text = '', failure = '', sessionId;
  return {
    line(line) {
      if (!line.startsWith('{')) return;
      let event;
      try { event = JSON.parse(line); } catch (error) { return console.error(`agentmesh: skipped an unreadable line from Codex: ${error.message}`); }
      if (event?.type === 'item.completed' && event.item?.type === 'file_change' &&
          event.item.status === 'completed' && Array.isArray(event.item.changes) && event.item.changes.length) progress?.('file_edited');
      if (event.type === 'thread.started') sessionId = event.thread_id;
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string' && event.item.text.trim()) text = event.item.text;
      if (event.type === 'turn.completed') failure = ''; // An earlier error was one that Codex recovered from.
      if (event.type === 'turn.failed' || event.type === 'error') failure = event.error?.message ?? event.message ?? 'Codex reported an error';
    },
    end: code => ({ ok: code === 0 && !failure && Boolean(text), text: failure || text, sessionId }),
  };
}

export function codex({ settings, home }) {
  const command = settings.command ?? ['codex'];
  const config = (key, value) => ['--config', `${key}=${JSON.stringify(value)}`]; // The same form works for new and for resumed sessions.
  const limits = tier => tier === 2 ? [] : ['--ignore-user-config', ...config('sandbox_mode', tier === 1 ? 'workspace-write' : 'read-only'), ...config('approval_policy', 'never'),
    ...(process.platform === 'win32' ? config('windows.sandbox', 'unelevated') : [])]; // The kind that needs no administrator setup. Without one, Codex refuses to run any command.
  return {
    ...cliDriver({
      harness: 'codex', confined: false, home, command,
      plan: (task, session, reply) => ({ reader: reader(task.progress), input: reply ? replyPrompt(task, reply) : taskPrompt(task),
        args: ['exec', ...(session ? ['resume'] : []), '--json', '--skip-git-repo-check', ...(settings.model ? ['--model', settings.model] : []), ...limits(task.action_tier), ...(session ? [session] : []), '-'] }),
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
