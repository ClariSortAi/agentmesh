// Wait for the actual board render. A virtual clock can finish while the
// browser is still fetching the agent list. Keep Chromium's control channel
// on the pipes of this disposable browser process, without a listening port.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

async function* replies(stream) {
  let rest = '';
  for await (const chunk of stream.setEncoding('utf8')) {
    const records = (rest + chunk).split('\0');
    rest = records.pop();
    for (const record of records) if (record) yield JSON.parse(record);
  }
}

export async function boardDom(browser, flags, url, inspect) {
  const child = spawn(browser, [...flags, '--remote-debugging-pipe', 'about:blank'], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']
  });
  let errors = '', sequence = 0, stage = 'launch';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-1200); });
  await once(child, 'spawn');
  const exit = once(child, 'exit');
  const [, , , input, output] = child.stdio;
  const messages = replies(output);
  // Events can arrive before the reply to Page.navigate. Retain document readiness
  // by loader so the initial about:blank can never satisfy the board wait.
  const ready = new Set();
  async function receive() {
    const { value, done } = await messages.next();
    if (done) throw new Error('Chromium exited during ' + stage + '\n' + errors);
    if (value.method === 'Page.lifecycleEvent' && value.params.name === 'DOMContentLoaded') {
      ready.add(value.params.loaderId);
    }
    return value;
  }
  // A cold browser on a shared runner can take longer to launch than to render.
  // Keep launch time separate from the board's own readiness deadline.
  const timeout = () => output.destroy(new Error('Chromium timeout during ' + stage + '\n' + errors));
  let timer = setTimeout(timeout, 35_000);
  async function send(method, params = {}, sessionId) {
    stage = method;
    const id = ++sequence;
    await new Promise((resolve, reject) => input.write(JSON.stringify({ id, method, params, sessionId }) + '\0',
      error => error ? reject(error) : resolve()));
    while (true) {
      const value = await receive();
      if (value.id !== id) continue;
      if (value.error) throw new Error(method + ': ' + value.error.message);
      return value.result;
    }
  }
  try {
    // Use the blank tab we launched. Creating a second renderer during startup
    // can stall before Chromium even contacts the test server.
    let targetId;
    while (!targetId) {
      const { targetInfos } = await send('Target.getTargets');
      targetId = targetInfos.find(info => info.type === 'page' && info.url === 'about:blank')?.targetId;
      if (!targetId) await sleep(50);
    }
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    await page('Page.enable');
    await page('Page.setLifecycleEventsEnabled', { enabled: true });
    clearTimeout(timer);
    timer = setTimeout(timeout, 22_000);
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
    if (input.writable) input.end(JSON.stringify({ id: ++sequence, method: 'Browser.close' }) + '\0');
    const shutdown = setTimeout(() => child.kill('SIGKILL'), 2000);
    try { await exit; } finally { clearTimeout(shutdown); }
  }
}
