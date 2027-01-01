import test from 'node:test';
import assert from 'node:assert/strict';
import { changedFiles, plan } from '../.github/ci-plan.mjs';

test('CI limits guide checks to documentation changes and preserves all platforms for tests and CSS', () => {
  const docs = ['README.md', 'docs/workers.md', 'docs/images/now.png'];
  assert.deepEqual(plan(docs), {
    scope: 'docs', jobs: [{ os: 'ubuntu-latest', node: '24' }], smoke: ['ubuntu-latest'],
  });
  const full = plan();
  for (const path of ['test/board.test.mjs', 'test/helpers/board-dom.mjs', 'src/ui/threads/style.css']) {
    const { scope, jobs, smoke } = plan([...docs, path]);
    assert.equal(scope, 'representative');
    assert.equal(jobs.length, 3);
    assert.deepEqual(new Set(jobs.map(j => j.os)), new Set(full.smoke));
    assert.deepEqual(new Set(jobs.map(j => j.node)), new Set(['22.13.0', '24', '26']));
    assert.deepEqual(smoke, ['ubuntu-latest']);
  }
});

test('CI keeps full coverage on executable, mixed, unknown and unavailable changes or manual runs', () => {
  const full = plan();
  assert.equal(full.scope, 'full');
  assert.equal(new Set(full.jobs.map(j => j.os + '/' + j.node)).size, 9);
  assert.equal(full.smoke.length, 3);
  for (const path of ['bin/agentmesh.mjs', 'package-lock.json', 'src/ui/threads/mesh.js', '.github/workflows/ci.yml',
    'docs/agent.mjs', 'docs/images/now.png\nREADME.md', 'scripts/check-delivery.mjs', 'unknown']) {
    assert.deepEqual(plan(['README.md', 'test/guide.test.mjs', path]), full, path);
  }
  for (const [event, base] of [['push', '0'.repeat(40)], ['pull_request', ''], ['workflow_dispatch', 'a'.repeat(40)]]) {
    assert.deepEqual(plan(changedFiles(event, base)), full);
  }
});
