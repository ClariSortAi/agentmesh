// A reply has no project or session. Its policy is local to this launch and does not change normal agy use.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Refused, cliDriver, cliOutput } from './interface.mjs';

const model = 'gemini-4-neon-high';
const deny = ['read_file', 'write_file', 'read_url', 'execute_url', 'download_url', 'command', 'mcp'].map(action => action + '(*)');
const policy = JSON.stringify({ toolPermission: 'strict', allowNonWorkspaceAccess: false, modelProvider: '', permissions: { deny } });
const command = ['agy'];
const args = ['--settings', policy, '--disable-slash-commands', '--mode', 'plan', '--sandbox', '--model', model,
  '--print-timeout', '180s', '--output-format', 'stream-json', '--input-format', 'stream-json'];

// A signed-in OS account must work from an empty profile. Never copy credentials, user rules,
// plugins or lifecycle hooks into a reply. A file-only sign-in is left on check-in.
function profile(cwd) {
  const dir = join(cwd, 'profile'), config = join(dir, 'config');
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(config, { mode: 0o700 });
  const clean = Object.fromEntries(Object.keys(process.env)
    .filter(k => /^(?:AGY_|ANTIGRAVITY_|GEMINI_|GOOGLE_|CLOUDSDK_|GH_TOKEN|GITHUB_TOKEN|OPENAI_API|ANTHROPIC_API)/i.test(k))
    .map(k => [k, undefined]));
  return { ...clean, HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: config };
}

async function inProfile(probe, flags) {
  const cwd = mkdtempSync(join(tmpdir(), 'agentmesh-agy-'));
  try { return await probe(command, flags, { cwd, env: profile(cwd) }); }
  finally { rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }); }
}

// Only send back the final result of a single text turn. Never return tool, error or reasoning output.
export function antigravityReplyReader() {
  let started = false, asked = false, finished = false, failed = false, text;
  return {
    line(line) {
      if (failed || !line.trim()) return;
      let row;
      try { row = JSON.parse(line); } catch { failed = true; return; }
      if (text || !row) { failed = true; return; }
      if (!started) {
        started = row.event === 'init' && row.init?.model === model && row.init.permission_mode === 'strict';
        failed = !started;
        return;
      }
      if (row.event === 'step_update') {
        const step = row.step_update;
        if (finished || !step || step.tool_name || !['ACTIVE', 'DONE'].includes(step.state)) failed = true;
        else if (step.step_type === 'user_input' && !asked) asked = step.state === 'DONE';
        else if (step.step_type === 'agent_response' && asked) finished = step.state === 'DONE';
        else failed = true;
        return;
      }
      const result = row.result;
      if (row.event !== 'result' || !finished || result?.status !== 'SUCCESS' || result.num_turns !== 1 ||
          typeof result.response !== 'string' || !result.response.trim()) failed = true;
      else text = result.response.trim();
    },
    end(code) {
      const ok = code === 0 && !failed && Boolean(text);
      return { ok, text: ok ? text : 'Antigravity did not complete a single text reply on the selected model.' };
    },
  };
}

export function antigravityReply({ settings, home, probe = cliOutput }) {
  const configured = !settings.command && settings.tier === 0 && settings.repliesOnly === true && settings.model === model;
  const driver = cliDriver({
    harness: 'antigravity', confined: false, home, command,
    plan(task, session, reply, cwd) {
      return { args, env: profile(cwd), reader: antigravityReplyReader(), input: JSON.stringify({ event: 'user', message: { content: task.prompt } }) + '\n' };
    },
  });
  async function replyAvailable(version) {
    if (!configured) return false;
    try { return (version || await inProfile(probe, ['--version'])).trim() === '1.6.7'; } catch { return false; }
  }
  async function signedIn() {
    if (!configured) return false;
    try {
      const [usage, models] = await Promise.all([inProfile(probe, ['usage', '--json']), inProfile(probe, ['models'])]);
      const account = JSON.parse(usage);
      if (account.status !== 'SUCCESS' || account.command?.name !== 'usage' ||
          !models.split(/\r?\n/).some(row => row.split(/\s+/, 1)[0] === model)) return false;
      const buckets = account.command.data.groups.find(g => g.name === 'Gemini Models')?.buckets;
      return Array.isArray(buckets) && buckets.length > 0 && buckets.every(b => typeof b.remaining_fraction === 'number' && b.remaining_fraction > 0);
    } catch { return false; }
  }
  return {
    ...driver, replyAvailable, signedIn,
    async start(task) {
      if (!configured || task?.replyOnly !== true || task.action_tier !== 0 || task.target_mode !== 'fresh' || task.workspace ||
          task.session_id || task.reply || typeof task.prompt !== 'string' || !task.prompt.trim()) {
        throw new Refused('Antigravity automatic replies require a fresh, message-only turn on the configured model.');
      }
      if (!await replyAvailable() || !await signedIn()) throw new Refused('Check the Antigravity CLI version, sign-in and model availability.');
      return driver.start(task);
    },
    async resume() { throw new Refused('Antigravity cannot resume a reply session.'); },
  };
}
