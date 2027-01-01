// One child per group of input errors in an unchanged environment. Reload
// the unmodified entry point for each argv. Keep independent processes for
// startup, stdin, persistent state and identity checks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(import.meta.url);
export function checkCliRefusals(cases, { cwd, env }) {
  const inputs = cases.map(([args]) => JSON.stringify(args));
  const result = spawnSync(process.execPath, ['--no-warnings', runner, ...inputs], {
    cwd, env, encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  if (result.error) throw result.error;
  const { status, stdout, stderr } = result;
  const errors = stderr.split('\0');
  assert.equal(status, 0, stderr);
  assert.equal(stdout, '');
  assert.equal(errors.pop(), '', 'unexpected stderr after the last command');
  assert.equal(errors.length, cases.length, stderr);
  for (const [i, [args, expected]] of cases.entries()) {
    const message = errors[i].trimEnd();
    const label = args.join(' ') + ': ' + message;
    assert.doesNotMatch(message, /[\r\n]/, label);
    if (typeof expected === 'string') assert.ok(message.startsWith(expected), label);
    else assert.match(message, expected, label);
  }
}

if (process.argv[1] === runner) {
  const entry = new URL('../../bin/agentmesh.mjs', import.meta.url);
  for (const [i, encoded] of process.argv.slice(2).entries()) {
    const args = JSON.parse(encoded);
    process.argv = [process.execPath, fileURLToPath(entry), ...args];
    process.exitCode = 0;
    entry.searchParams.set('case', i);
    await import(entry.href);
    assert.equal(process.exitCode, 1, 'expected rejection of ' + args[0]);
    process.stderr.write('\0'); // Delimit each command's actual stderr, even if empty.
    process.exitCode = 0;
  }
}
