// Wait for the actual board render. A virtual clock can finish while the
// browser is still fetching the agent list. Keep Chromium's control channel
// on the pipes of this disposable browser process, without a listening port.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

async function* replies(stream) {
  let rest = '';
  for await (const chunk of stream.setEncoding('utf8')) {
    const records = (rest + chunk).split('\0');
    rest = records.pop();
    for (const record of records) if (record) yield JSON.parse(record);
  }
}

// On a cold CI image even the first response on the debugging pipe can
// take tens of seconds. Keep a separate short deadline for page assertions.
const launchBudget = 75_000, pageBudget = 22_000;
export const browserTestTimeout = launchBudget + pageBudget + 20_000;
class LaunchTimeout extends Error {}

export async function boardDom(browser, flags, url, inspect) {
  const profileArg = '--user-data-dir=';
  const prefix = flags.find(flag => flag.startsWith(profileArg))?.slice(profileArg.length) || join(tmpdir(), 'mesh-browser');
  const options = new Set(flags.filter(flag => !flag.startsWith(profileArg)));
  options.add('--disable-background-mode');
  options.add('--disable-gpu');
  if (process.platform === 'linux') options.add('--password-store=basic');
  if (process.platform === 'darwin') options.add('--use-mock-keychain');
  // A stalled cold start may consume part of the launch budget. Only restart
  // before navigation, so neither the board nor the inspection runs twice.
  const deadline = performance.now() + launchBudget;
  for (let attempt = 0; ; attempt++) {
    const profile = await mkdtemp(prefix + '-');
    try {
      const launchMs = attempt ? Math.max(1, deadline - performance.now()) : 50_000;
      return await visit(browser, [...options, profileArg + profile], url, inspect, launchMs);
    } catch (error) {
      if (attempt || !(error instanceof LaunchTimeout)) throw error;
    } finally {
      // Async rm rescans the profile on ENOTEMPTY if a browser helper flushed
      // a late file. Remove only the fresh directory owned by this attempt.
      await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  }
}

async function visit(browser, flags, url, inspect, launchMs) {
  const child = spawn(browser, [...flags, '--remote-debugging-pipe', 'about:blank'], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']
  });
  let errors = '', sequence = 0, stage = 'launch';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-1200); });
  await once(child, 'spawn');
  const closed = once(child, 'close');
  const [, , , input, output] = child.stdio;
  // Interrupt only the outstanding command, leaving both pipes available for
  // an orderly Browser.close if startup or a page inspection times out.
  const interruption = Promise.withResolvers();
  input.on('error', interruption.reject);
  const messages = replies(output);
  // Events can arrive before the reply to Page.navigate. Retain document readiness
  // by loader so the initial about:blank can never satisfy the board wait.
  const ready = new Set();
  let targetId;
  async function receive() {
    const { value, done } = await Promise.race([messages.next(), interruption.promise]);
    if (done) throw new Error('Chromium exited during ' + stage + '\n' + errors);
    if (value.method === 'Page.lifecycleEvent' && value.params.name === 'DOMContentLoaded') {
      ready.add(value.params.loaderId);
    }
    if (value.method === 'Target.targetCreated' && value.params.targetInfo.type === 'page') {
      targetId ??= value.params.targetInfo.targetId;
    }
    return value;
  }
  // A cold browser on a shared runner can take longer to launch than to render.
  // Keep launch time separate from the board's own readiness deadline.
  const timeout = Type => interruption.reject(new Type('Chromium timeout during ' + stage + '\n' + errors));
  let timer = setTimeout(timeout, launchMs, LaunchTimeout);
  async function send(method, params = {}, sessionId) {
    stage = method;
    const id = ++sequence;
    input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    while (true) {
      const value = await receive();
      if (value.id !== id) continue;
      if (value.error) throw new Error(method + ': ' + value.error.message);
      return value.result;
    }
  }
  try {
    // Discovery reports existing pages and those created after the response.
    // Only this test owns the profile. Its first page may not yet have a URL.
    await send('Target.setDiscoverTargets', { discover: true });
    stage = 'initial page';
    while (!targetId) await receive();
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    await page('Page.enable');
    await page('Page.setLifecycleEventsEnabled', { enabled: true });
    clearTimeout(timer);
    timer = setTimeout(timeout, pageBudget, Error);
    const { errorText, loaderId } = await page('Page.navigate', { url });
    if (errorText || !loaderId) throw new Error('Board navigation failed: ' + (errorText ?? 'missing loader'));
    stage = 'board document';
    while (!ready.has(loaderId)) await receive();
    await page('Page.bringToFront');
    // The board applies names and discovery labels together. Check readiness
    // and take the snapshot in one read so no node ID crosses a navigation.
    while (true) {
      const { result, exceptionDetails } = await page('Runtime.evaluate', {
        expression: inspect ? '('+inspect.toString()+')()' : 'document.querySelector("span.name") && document.documentElement.outerHTML',
        returnByValue: true, awaitPromise: true,
      });
      if (exceptionDetails) throw new Error('Could not read board DOM: ' + (exceptionDetails.exception?.description || exceptionDetails.text));
      if (inspect || result.type === 'string') return result.value;
      stage = 'first board render';
      await sleep(40);
    }
  } finally {
    clearTimeout(timer);
    // Keep the command pipe open so EOF cannot interrupt Browser.close. Wait
    // for the browser and inherited stdio to close before cleaning the profile.
    if (input.writable) input.write(JSON.stringify({ id: ++sequence, method: 'Browser.close' }) + '\0');
    const shutdown = setTimeout(() => child.kill('SIGKILL'), 4500);
    try {
      // The async iterator owns the output pipe. Drain the final response and
      // lifecycle notifications so Node observes EOF, including on Windows.
      for await (const _ of messages) { /* shutdown */ }
    } finally {
      try { await closed; } finally { clearTimeout(shutdown); }
    }
  }
}
