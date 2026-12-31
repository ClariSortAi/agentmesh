import { openCodex } from './codex-session-app.mjs';
import { runLiveSession } from './live-session.mjs';

export const runCodexSession = (args, options) => runLiveSession('codex', openCodex, args, options);
