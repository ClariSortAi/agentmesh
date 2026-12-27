// Runs any other command-line agent from a short description in drivers/<name>.yaml, without writing code.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { Refused, cliDriver, replyPrompt, taskPrompt } from './interface.mjs';

const args = z.array(z.string());
const schema = z.strictObject({
  command: args.min(1), // The program and its fixed arguments. {prompt}, {session_id} and {workspace} are filled in; no shell is involved.
  tiers: z.strictObject({ 0: args.optional(), 1: args.optional(), 2: args.optional() }), // Extra arguments per action tier. A tier left out is refused.
  resume: args.optional(), // Extra arguments that continue {session_id}. Without it, an answered question starts a new run with the answer included.
  result: z.string().optional(), // Where the answer is in JSON output, such as "response" or "message.content.0.text". Without it, all output is the answer.
  session: z.string().optional(), // Where the session id is in JSON output.
  fail_on: z.string().optional(), // A pattern that means failure even when the program exits normally.
  env: z.record(z.string(), z.string()).default({}),
  confined: z.boolean().default(false), // Set to true only if a tier 0 run cannot read outside its folder.
});

export function parseDriver(text, source) {
  const result = schema.safeParse(parse(text) ?? {});
  if (!result.success) throw new Error(`${source}: ${result.error.issues.map(i => `${i.path.join('.') || 'file'}: ${i.message}`).join('; ')}`);
  if (result.data.fail_on) new RegExp(result.data.fail_on); // Refuse a broken pattern now, not after the first run.
  return result.data;
}

const pick = (value, path) => path.split('.').reduce((at, key) => at?.[key], value);

function reader({ result, session, fail_on }) {
  const lines = [];
  let size = 0;
  return {
    line(text) { size += text.length; if (size < 4_000_000) lines.push(text); },
    end(code) {
      const output = lines.join('\n'), failed = code !== 0 || (fail_on && new RegExp(fail_on, 'i').test(output));
      if (!result && !session) return { ok: !failed, text: failed ? '' : output.trim() };
      const values = [];
      try { values.push(JSON.parse(output)); } catch { // Not one JSON value, so read it as one value per line. Lines that are not JSON are progress text.
        for (const line of lines) if (/^\s*[{[]/.test(line)) try { values.push(JSON.parse(line)); } catch (error) { console.error(`agentmesh: skipped an unreadable output line: ${error.message}`); }
      }
      const last = path => path && values.map(v => pick(v, path)).filter(v => typeof v === 'string').at(-1);
      const text = result ? last(result) : output.trim();
      return { ok: !failed && text != null, text: failed ? '' : text ?? '', sessionId: last(session) };
    },
  };
}

export function genericCli({ name, settings, home }) {
  const file = join(home, 'drivers', `${name}.yaml`);
  if (!existsSync(file)) throw new Error(`There is no driver "${name}": use claude-code, codex or remote-a2a, or create ${file}`);
  const spec = parseDriver(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), file);
  const base = settings.command ?? spec.command;
  return cliDriver({
    harness: name, confined: spec.confined, home, command: base.slice(0, 1),
    plan(task, session, reply, cwd) {
      const extra = spec.tiers[task.action_tier];
      if (!extra) throw new Refused(`The "${name}" driver does not allow tier ${task.action_tier} tasks`);
      if (task.target_mode === 'resume_cold_only' && !spec.resume) throw new Refused(`The "${name}" driver cannot continue a session`);
      const continues = Boolean(session && spec.resume), input = continues && reply ? replyPrompt(task, reply) : taskPrompt(task);
      const values = { prompt: input, session_id: session ?? '', workspace: cwd };
      const parts = [...base.slice(1), ...(continues ? spec.resume : []), ...extra];
      return { reader: reader(spec), env: spec.env, input: parts.some(p => p.includes('{prompt}')) ? '' : input, args: parts.map(p => p.replace(/\{(prompt|session_id|workspace)\}/g, (_, key) => values[key])) };
    },
  });
}
