// Start Chromium lazily, once per test file. Each visit has its own off-the-record
// context so even two boards on the same origin cannot share storage or cookies.
// The pipe never opens a debugging port or connects to a user's existing profile.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

export const dashboardBrowser = [
  process.env.AGENTMESH_QA_BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(p => p && existsSync(p));

async function* replies(stream) {
  let rest = '';
  for await (const chunk of stream.setEncoding('utf8')) {
    const records = (rest + chunk).split('\0');
    rest = records.pop();
    for (const record of records) if (record) yield JSON.parse(record);
  }
}

const launchBudget = 75_000, pageBudget = 22_000;
export const browserTestTimeout = launchBudget + pageBudget + 20_000;
class LaunchTimeout extends Error {}

let browser, queue = Promise.resolve();
after(async () => {
  await queue;
  await browser?.close();
});

// One pipe reader at a time. A failure discards the whole browser. Only a
// cold start timeout before navigation can retry, never the inspection.
export function boardDom(url, inspect) {
  const result = queue.then(async () => {
    const deadline = performance.now() + launchBudget;
    for (let attempt = 0; ; attempt++) {
      browser ??= await launch();
      try {
        return await browser.visit(url, inspect, attempt ? Math.max(1, deadline - performance.now()) : 50_000);
      } catch (error) {
        const failed = browser;
        browser = undefined;
        try { await failed.close(); }
        catch (cleanup) { throw new AggregateError([error, cleanup], 'Browser visit and cleanup failed'); }
        if (attempt || !(error instanceof LaunchTimeout)) throw error;
      }
    }
  });
  queue = result.catch(() => {});
  return result;
}

async function launch() {
  const profile = await mkdtemp(join(tmpdir(), 'mesh-browser-'));
  const remove = () => rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  const flags = [
    '--headless', '--disable-background-networking', '--disable-extensions', '--disable-sync', '--no-first-run',
    '--no-default-browser-check', '--no-proxy-server', '--disable-background-mode', '--disable-gpu',
    '--user-data-dir=' + profile, '--remote-debugging-pipe',
  ];
  if (process.platform === 'linux') {
    flags.push('--password-store=basic');
    if (process.env.CI) flags.push('--no-sandbox');
  }
  if (process.platform === 'darwin') flags.push('--use-mock-keychain');
  let child;
  try {
    child = spawn(dashboardBrowser, [...flags, 'about:blank'], {
      windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']
    });
    await once(child, 'spawn');
  } catch (error) {
    await remove();
    throw error;
  }
  const closed = once(child, 'close');
  const [, , , input, output] = child.stdio;
  const messages = replies(output);
  let errors = '', sequence = 0, interruption;
  child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-1200); });
  input.on('error', error => interruption?.reject(error));

  async function visit(url, inspect, launchMs) {
    if (sequence) errors = '';
    let stage = 'launch', sessionId;
    interruption = Promise.withResolvers();
    const timeout = Type => interruption.reject(new Type('Chromium timeout during ' + stage + '\n' + errors));
    let timer = setTimeout(timeout, launchMs, LaunchTimeout);
    // Page events can arrive before the reply to Page.navigate.
    const ready = new Set();
    async function receive() {
      const { value, done } = await Promise.race([messages.next(), interruption.promise]);
      if (done) throw new Error('Chromium exited during ' + stage + '\n' + errors);
      if (value.sessionId === sessionId && value.method === 'Page.lifecycleEvent' && value.params.name === 'DOMContentLoaded') {
        ready.add(value.params.loaderId);
      }
      return value;
    }
    async function send(method, params = {}, session) {
      stage = method;
      if (!input.writable || child.exitCode !== null) throw new Error('Chromium closed before ' + stage + '\n' + errors);
      const id = ++sequence;
      input.write(JSON.stringify({ id, method, params, sessionId: session }) + '\0');
      while (true) {
        const value = await receive();
        if (value.id !== id) continue;
        if (value.error) throw new Error(method + ': ' + value.error.message);
        return value.result;
      }
    }
    try {
      const { browserContextId } = await send('Target.createBrowserContext', { disposeOnDetach: true });
      const { targetId } = await send('Target.createTarget', { browserContextId, url: 'about:blank' });
      ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }));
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
      while (true) {
        const { result, exceptionDetails } = await page('Runtime.evaluate', {
          expression: inspect ? '('+inspect.toString()+')()' : 'document.querySelector("span.name") && document.documentElement.outerHTML',
          returnByValue: true, awaitPromise: true,
        });
        if (exceptionDetails) throw new Error('Could not read board DOM: ' + (exceptionDetails.exception?.description || exceptionDetails.text));
        if (inspect || result.type === 'string') {
          await send('Target.disposeBrowserContext', { browserContextId });
          return result.value;
        }
        stage = 'first board render';
        await sleep(40);
      }
    } finally {
      clearTimeout(timer);
      interruption = undefined;
    }
  }

  async function close() {
    if (input.writable) input.write(JSON.stringify({ id: ++sequence, method: 'Browser.close' }) + '\0');
    const shutdown = setTimeout(() => child.kill('SIGKILL'), 4500);
    try {
      // Drain the pipe so inherited file handles close before profile deletion on Windows.
      for await (const _ of messages) { /* shutdown */ }
    } finally {
      try { await closed; } finally { clearTimeout(shutdown); await remove(); }
    }
  }
  return { visit, close };
}
