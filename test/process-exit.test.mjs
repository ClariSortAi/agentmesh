// Exercise POSIX errno ordering in this test process only. No signal reaches the OS.
import assert from 'node:assert/strict';
import test from 'node:test';
import { killTree } from '../src/core/process.mjs';

const posix = { skip:process.platform === 'win32' };
const pid = process.pid + 1;
const errno = code => Object.assign(new Error(code), { code });

test('a competing stop can win after EPERM, but only ESRCH on the same group confirms exit', posix, async t => {
  const signals = [];
  let probes = 0;
  t.mock.method(process, 'kill', (target, signal) => {
    assert.equal(target, -pid);
    if (signal !== 0) {
      signals.push(signal);
      throw errno('EPERM');
    }
    if (!signals.length) return true;
    if (++probes === 1) throw errno('EPERM');
    throw errno('ESRCH');
  });
  assert.equal(await killTree(pid, { graceMs:1000 }), true);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(probes, 2);
});

test('a missing leader cannot mask EPERM on a remaining group or trigger escalation', posix, async t => {
  const denied = errno('EPERM'), signals = [];
  t.mock.method(process, 'kill', (target, signal) => {
    if (target === pid) throw errno('ESRCH');
    assert.equal(target, -pid);
    if (signal !== 0) signals.push(signal);
    throw denied;
  });
  await assert.rejects(killTree(pid, { graceMs:0 }), error => error === denied);
  assert.deepEqual(signals, ['SIGTERM']);
});

test('ESRCH on the signal itself ends the stop before a process ID can be reused', posix, async t => {
  const signals = [];
  t.mock.method(process, 'kill', (target, signal) => {
    if (target === -pid) throw errno('ESRCH');
    assert.equal(target, pid);
    if (signal === 0) return true;
    signals.push(signal);
    throw errno('ESRCH');
  });
  assert.equal(await killTree(pid, { graceMs:0 }), true);
  assert.deepEqual(signals, ['SIGTERM']);
});

test('a denied final stop preserves the original error while the target exists', posix, async t => {
  const denied = errno('EPERM'), signals = [];
  t.mock.method(process, 'kill', (target, signal) => {
    assert.equal(target, -pid);
    if (signal === 0) return true;
    signals.push(signal);
    if (signal === 'SIGKILL') throw denied;
    return true;
  });
  await assert.rejects(killTree(pid, { graceMs:0 }), error => error === denied);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});
