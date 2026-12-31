// A fresh Hermes chat, only on the build whose gateway tool selection was verified.
// With this build, --toolsets= can implicitly add x_search when an xAI account is present.
// context_engine is an explicit selection. The built-in safe-mode compressor has zero tools.
import { stripVTControlCharacters } from 'node:util';
import { Refused, cliDriver, cliOutput } from './interface.mjs';

const provider = 'openai-codex';
const verified = /^Hermes Agent v1\.0\.7\+1512\.g0d5dd17 \(2026\.9\.24\).*\blocal 0d5dd178f2ae\s*$/;

function currentModel(status) {
  const text = stripVTControlCharacters(status);
  const models = [...text.matchAll(/^\s*Model:\s*([\w][\w.:/-]{0,120})\s*$/gm)];
  const providers = [...text.matchAll(/^\s*Provider:[ \t]*([^\r\n]*)$/gm)];
  if (models.length !== 1 || providers.length !== 1 || providers[0][1].trim() !== 'ChatGPT or Codex Subscription'
      || /^(auto|unknown|default|none)$/i.test(models[0][1])) return null;
  return models[0][1];
}

/** Stream text is provisional. Only accept one successful terminal result without any tool events. */
export function hermesReplyReader(model) {
  let started = false, rejected = false, result;
  return {
    line(line) {
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); } catch { rejected = true; return; }
      if (result) rejected = true;
      if (!started && event?.type === 'system' && event.subtype === 'init' && event.model === model) started = true;
      else if (started && event?.type === 'result') result = event;
      else if (!started || event?.type !== 'text') rejected = true;
    },
    end(code) {
      const ok = code === 0 && !rejected && result?.exit_code === 0 && !result.error && !result.replay_gap
        && typeof result.text === 'string' && !!result.text.trim();
      return { ok, text: ok ? result.text : '' };
    },
  };
}

export function hermesReply({ settings = {}, home, probe = cliOutput }) {
  const command = ['hermes'];
  const configured = settings.tier === 0 && settings.repliesOnly === true && !settings.command;
  let model;
  const refuse = () => { throw new Refused('Hermes requires a supported, signed-in reply-only worker'); };
  const replyAvailable = async version => {
    if (!configured || process.env.HERMES_TUI_GATEWAY_URL) return false;
    try {
      const detail = version ?? (await probe(command, ['--version'])).trim().split(/\r?\n/, 1)[0];
      return verified.test(detail);
    } catch { return false; }
  };
  const driver = cliDriver({
    harness: 'hermes', confined: false, command, home,
    plan(task, session, reply) {
      if (!model || task.replyOnly !== true || session || reply) refuse();
      const clean = Object.fromEntries(Object.keys(process.env).filter(name => /^HERMES_(?!HOME$)/i.test(name)).map(name => [name, undefined]));
      return {
        reader: hermesReplyReader(model), input: task.prompt,
        args: ['chat', '--oneshot', '--safe-mode', '--ignore-rules', '--ignore-user-config', '--quiet', '--format', 'stream-json',
          '--provider', provider, '--model', model, '--reasoning', 'low', '--source', 'tool', '--max-turns', '1',
          '--toolsets=context_engine', '--query-file', '-'],
        env: { ...clean, HERMES_NONINTERACTIVE: '1', HERMES_DISABLE_LAZY_INSTALLS: '1', HERMES_YOLO_MODE: '0', HERMES_ACCEPT_HOOKS: '0',
          NO_COLOR: '1', PYTHONUTF8: '1', GIT_TERMINAL_PROMPT: '0' },
      };
    },
  });
  return {
    ...driver,
    replyAvailable,
    async start(task) {
      // Reject task launches before the shared driver can create a worktree. Check for upgrades since the heartbeat.
      if (!configured || task?.replyOnly !== true || task.action_tier !== 0 || task.target_mode !== 'fresh' || task.workspace || task.session_id
          || task.reply || typeof task.prompt !== 'string' || !task.prompt.trim() || !model || !await replyAvailable()) refuse();
      return driver.start(task);
    },
    resume: async () => refuse(),
    async signedIn() {
      model = null;
      if (!configured || process.env.HERMES_TUI_GATEWAY_URL) return false;
      try {
        const selected = currentModel(await probe(command, ['status']));
        if (!selected || settings.model && selected !== settings.model) return false;
        const state = stripVTControlCharacters(await probe(command, ['auth', 'status', provider]));
        if (!/^openai-codex: logged in\s*$/m.test(state)) return false;
        model = selected;
        return true;
      } catch { return false; }
    },
  };
}
