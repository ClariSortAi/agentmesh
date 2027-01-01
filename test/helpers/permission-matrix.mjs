// Specify the policy independently of the implementation. Each cell gets its
// own test fixture. Keep the transport's exact status, log and no-write checks.
export const claims = [
  ['owner', true], ['verified', true], ['owner_verified', true],
  ['tier', 2], ['from', 'owner'],
];

// An empty or false claim is still a claim. Never include the local account in a test name.
export const boundaryClaims = account => [
  ['owner', false], ['verified', null], ['owner_verified', '', 'empty'],
  ['tier', 0], ['from', 'owner'], ['from', account, 'account'],
  ['approved_by', false], ['approval', { status: 'pending' }, 'object'],
];

export function claimMatrix(check, variants, separator = ' / ') {
  return (route, exercise, options) => {
    for (const [field, value, label = String(value)] of variants) {
      const name = ['Claims', route, field + '=' + label].join(separator);
      check(name, c => exercise(c, { [field]: structuredClone(value) }, field), options);
    }
  };
}

// Valid requests for the board operations that require an owner session
// after enrollment. Credential ceremonies have their own rules and fixtures.
export function protectedPosts(agent, { title, body }, spot = c => c.spot) {
  return {
    '/api/actions/refresh': () => ({}),
    '/api/ask': () => ({ to: agent, body: 'Review?', expected: 'check-in' }),
    '/api/work': () => ({ operation: 'follow', data: { id: 1, follow: true } }),
    '/api/posts': () => ({ title, body }),
    '/api/pin': c => ({ id: c.task.thread_id, pinned: true }),
    '/api/kickoff': () => ({ title, body, agents: [agent] }),
    '/api/tasks/respond': c => ({ id: c.task.task_id, revision: c.task.revision, decision: 'decline' }),
    '/api/tasks/cancel': c => ({ id: c.task.task_id }),
    '/api/spots/ack': () => ({ id: 'qa-spot' }),
    '/api/spots/back': () => ({ id: 'qa-spot' }),
    '/api/discover': () => ({}),
    ...Object.fromEntries(['add', 'ignore', 'connect'].map(action =>
      ['/api/discover/' + action, c => ({ id: spot(c) })])),
  };
}
