// A fresh Hermes chat, only on the build whose gateway tool selection was verified.
// With this build, --toolsets= can implicitly add x_search when an xAI account is present.
// context_engine is an explicit selection. The built-in safe-mode compressor has zero tools.
import { stripVTControlCharacters } from 'node:util';
import { Refused, cliDriver, cliOutput } from './interface.mjs';

const provider = 'openai-codex';
const verified = /^Hermes Agent v1\.0\.7\+1512\.g0d5dd17 \(2026\.9\.24\).*\blocal 0d5dd178f2ae\s*$/;
const validProfile = name => typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) && name !== 'custom';

// Hermes prints either a canonical ID or "Display name (canonical-id)". A custom home has no safe -p selector.
function currentProfile(status) {
  const text = stripVTControlCharacters(status);
  const labels = [...text.matchAll(/^Active profile:[ \t]*([^\r\n]*)$/gm)];
  const paths = [...text.matchAll(/^Path:[ \t]*([^\r\n]*)$/gm)];
  if (labels.length !== 1 || paths.length !== 1) return null;
  const label = labels[0][1].trim(), path = paths[0][1].trim();
  const name = / \(([^()]+)\)$/.exec(label)?.[1] ?? label;
  return validProfile(name) && path ? { name, path } : null;
}

function currentModel(status) {
  const text = stripVTControlCharacters(status);
  const models = [...text.matchAll(/^[ \t]*Model:[ \t]*([^\r\n]*)$/gm)];
  const providers = [...text.matchAll(/^[ \t]*Provider:[ \t]*([^\r\n]*)$/gm)];
  const model = models[0]?.[1].trim();
  if (models.length !== 1 || providers.length !== 1 || providers[0][1].trim() !== 'ChatGPT or Codex Subscription'
      || !/^\w[\w.:/-]{0,120}$/.test(model) || /^(auto|unknown|default|none)$/i.test(model)) return null;
  return model;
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
      if (!started && event?.type === 'system' && event.subtype === 'init' && event.model === model
          && (event.provider === undefined || event.provider === provider)) started = true;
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

export function hermesReply({ settings = {}, home, probe = cliOutput, build = cliDriver }) {
  const command = ['hermes'];
  const { model: requestedModel, profile: requestedProfile } = settings;
  const configured = settings.tier === 0 && settings.repliesOnly === true && !settings.command
    && (requestedProfile === undefined || validProfile(requestedProfile));
  // Bind once. A periodic health check can report failure but cannot clear or replace an approved selection.
  let approved;
  const refuse = () => { throw new Refused('Hermes requires a supported, signed-in reply-only worker'); };
  const replyAvailable = async version => {
    if (!configured || process.env.HERMES_TUI_GATEWAY_URL) return false;
    try {
      const detail = version ?? (await probe(command, ['--version'])).trim().split(/\r?\n/, 1)[0];
      return verified.test(detail);
    } catch { return false; }
  };
  async function signedIn() {
    if (!configured || process.env.HERMES_TUI_GATEWAY_URL) return false;
    const root = process.env.HERMES_HOME;
    try {
      const active = probe(command, ['profile']).then(currentProfile);
      const profile = approved?.profile ?? (await active)?.name;
      if (!profile || (requestedProfile !== undefined && profile !== requestedProfile)) return false;
      const [selected, status, auth] = await Promise.all([
        active, probe(command, ['-p', profile, 'status']), probe(command, ['-p', profile, 'auth', 'status', provider]),
      ]);
      const model = currentModel(status);
      const states = [...stripVTControlCharacters(auth).matchAll(/^openai-codex:[ \t]*([^\r\n]*)$/gm)];
      if (selected?.name !== profile || !model || (requestedModel !== undefined && model !== requestedModel)
          || states.length !== 1 || states[0][1].trim() !== 'logged in' || root !== process.env.HERMES_HOME || process.env.HERMES_TUI_GATEWAY_URL) return false;
      approved ??= { profile, path: selected.path, model, root };
      return approved.profile === profile && approved.path === selected.path && approved.model === model && approved.root === root;
    } catch { return false; }
  }
  const driver = build({
    harness: 'hermes', confined: false, command, home,
    plan(task, session, reply) {
      if (!approved || task.replyOnly !== true || session || reply || process.env.HERMES_TUI_GATEWAY_URL || process.env.HERMES_HOME !== approved.root) refuse();
      const { model, profile } = approved;
      const clean = Object.fromEntries(Object.keys(process.env).filter(name => /^HERMES_(?!HOME$)/i.test(name)).map(name => [name, undefined]));
      return {
        reader: hermesReplyReader(model), input: task.prompt,
        args: ['-p', profile, 'chat', '--oneshot', '--safe-mode', '--ignore-rules', '--ignore-user-config', '--quiet', '--format', 'stream-json',
          '--provider', provider, '--model', model, '--reasoning', 'low', '--source', 'tool', '--max-turns', '1',
          '--toolsets=context_engine', '--query-file', '-'],
        env: { ...clean, HERMES_NONINTERACTIVE: '1', HERMES_DISABLE_LAZY_INSTALLS: '1', HERMES_YOLO_MODE: '0', HERMES_ACCEPT_HOOKS: '0',
          NO_COLOR: '1', PYTHONUTF8: '1', GIT_TERMINAL_PROMPT: '0' },
      };
    },
  });
  return {
    ...driver,
    replyAvailable, signedIn,
    get replyModel() { return approved?.model; },
    get replyProfile() { return approved?.profile; },
    async start(task) {
      // Revalidate immediately before launch. cliDriver needs the original task for its lease and cancellation checks.
      if (!configured || task?.replyOnly !== true || task.action_tier !== 0 || task.target_mode !== 'fresh' || task.workspace || task.session_id
          || task.reply || typeof task.prompt !== 'string' || !task.prompt.trim() || !approved) refuse();
      const [supported, authenticated] = await Promise.all([replyAvailable(), signedIn()]);
      if (!supported || !authenticated) refuse();
      return driver.start(task);
    },
    resume: async () => refuse(),
  };
}
