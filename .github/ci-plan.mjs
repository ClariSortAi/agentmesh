// Only known low-risk paths reduce CI. Unknown changes and manual runs get the
// complete matrix. Never interpolate a file name or event payload into a shell.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const platforms = ['ubuntu-latest', 'windows-latest', 'macos-latest'];
const versions = ['22.13.0', '24', '26'];
const docs = /^(?:(?:README|CHANGELOG|SECURITY|CONTRIBUTING|CODE_OF_CONDUCT)\.md|docs\/[\w-]+\.md|docs\/images\/[\w-]+\.png)$/;
const testsOrStyles = /^(?:test\/(?:[\w-]+\/)*[\w.-]+\.mjs|src\/ui\/threads\/[\w-]+\.css)$/;

export function plan(files = []) {
  if (files.length && files.every(path => docs.test(path))) {
    return { scope: 'docs', jobs: [{ os: platforms[0], node: '24' }], smoke: platforms.slice(0, 1) };
  }
  if (files.length && files.every(path => docs.test(path) || testsOrStyles.test(path))) {
    // Each OS and Node line still runs the entire suite once.
    return { scope: 'representative', jobs: platforms.map((os, i) => ({ os, node: versions[i] })), smoke: platforms.slice(0, 1) };
  }
  return { scope: 'full', jobs: platforms.flatMap(os => versions.map(node => ({ os, node }))), smoke: platforms };
}

export function changedFiles(event, base) {
  if (!['push', 'pull_request'].includes(event) || !/^[0-9a-f]{40}$/.test(base) || /^0+$/.test(base)) return [];
  try {
    // HEAD is the tested merge commit on pull requests. A rename must account for
    // both paths, including a deleted source file moved into the docs tree.
    const diff = execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    return diff.split('\0').filter(Boolean);
  } catch {
    console.error('Diff unavailable. Running all checks.');
    return [];
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { scope, jobs, smoke } = plan(changedFiles(process.env.GITHUB_EVENT_NAME, process.env.BASE_SHA));
  console.log('scope=' + scope);
  console.log('jobs=' + JSON.stringify(jobs));
  console.log('smoke=' + JSON.stringify(smoke));
}
