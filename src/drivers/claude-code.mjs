// Runs Claude Code headless. Tiers 0 and 1 use its restricted mode: no user settings, hooks or MCP servers, and file tools that stay in the folder.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isAlive } from '../core/process.mjs';
import { Blocked, cliDriver, replyPrompt, taskPrompt } from './interface.mjs';

const READ = ['Read', 'Grep', 'Glob'];

/** Sessions that are open now. Claude Code keeps one record per process, named after its id. A half-written record counts as unknown. */
export function openSessions(folder) {
  const found = { ids: new Set(), unknown: 0 };
  for (const file of existsSync(folder) ? readdirSync(folder) : []) {
    const pid = Number(/^(\d+)\.json$/.exec(file)?.[1]);
    if (!pid || !isAlive(pid)) continue;
    try { found.ids.add(JSON.parse(readFileSync(join(folder, file), 'utf8')).sessionId); } catch (error) { found.unknown++; console.error(`agentmesh: cannot read the session record of process ${pid}: ${error.message}`); }
  }
  return found;
}

const steps = new Map([['Read','file_read'], ['Glob','searched'], ['Grep','searched'], ['Edit','file_edited'], ['Write','file_edited']]);
function reader(progress) {
  const pending = new Map();
  let result = null;
  return {
    line(text) {
      if (!text.startsWith('{')) return;
      let event;
      try { event = JSON.parse(text); } catch (error) { return console.error(`agentmesh: skipped an unreadable line from Claude Code: ${error.message}`); }
      if (event?.type === 'result') result = event;
      if (!progress || !Array.isArray(event?.message?.content)) return;
      for (const part of event.message.content) {
        if (event.type === 'assistant' && part?.type === 'tool_use' && typeof part.id === 'string' && steps.has(part.name))
          pending.set(part.id, steps.get(part.name));
        if (event.type === 'user' && part?.type === 'tool_result' && pending.has(part.tool_use_id)) {
          const kind = pending.get(part.tool_use_id);
          pending.delete(part.tool_use_id);
          if (!part.is_error) progress(kind);
        }
      }
    },
    end: code => ({ ok: code === 0 && result?.is_error === false, text: typeof result?.result === 'string' ? result.result : '', sessionId: result?.session_id }),
  };
}

export function claudeCode({ settings, home, configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude') }) {
  const records = join(configDir, 'sessions');
  const limits = tier => {
    if (tier === 2) return []; // The owner approved it, so it runs with the owner's own settings. Whatever those would ask about is refused.
    const extra = tier === 1 ? ['Edit', 'Write', ...settings.allow.map(rule => rule.split('(', 1)[0])] : [], allowed = tier === 1 ? settings.allow : [];
    return ['--restricted', '--strict-mcp-config', '--tools', [...new Set([...READ, ...extra])].join(','), '--permission-mode', tier === 1 ? 'acceptEdits' : 'dontAsk', ...allowed.flatMap(rule => ['--allowedTools', rule])];
  };
  return cliDriver({
    harness: 'claude-code', confined: true, home, command: settings.command ?? ['claude'],
    sessions: () => openSessions(records).ids.size,
    async guard(session) {
      const { ids, unknown } = openSessions(records);
      if (ids.has(session)) throw new Blocked(`Session ${session} is open in another window (session_open_interactive). Close it, then answer here to try again`);
      if (unknown) throw new Blocked(`An open Claude Code window could not be identified, so session ${session} may be in use. Answer here to try again`);
    },
    plan(task, session, reply) {
      const sessionId = session ?? randomUUID();
      return { sessionId, reader: reader(task.progress), input: reply ? replyPrompt(task, reply) : taskPrompt(task),
        args: ['--print', '--output-format', 'stream-json', '--verbose', ...(session ? ['--resume', session] : ['--session-id', sessionId]), ...(settings.model ? ['--model', settings.model] : []), ...limits(task.action_tier)] };
    },
  });
}
