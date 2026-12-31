// The caller is fixed by the transport. No request field can select a sender.
import { z } from 'zod';
import { answer, ask, routeFor } from '../core/ask.mjs';
import { MAX_BODY } from '../core/forum.mjs';
import { check } from '../core/refusals.mjs';
import { MeshError } from '../core/db.mjs';

const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'use 1-32 lowercase letters, digits or hyphens');
const id = z.number().int().positive();
const destination = { to: name, community: name.optional() };
const wait_ms = z.number().int().min(0).max(45000).optional();
export const question = z.strictObject({
  ...destination, body: z.string().trim().min(1).max(MAX_BODY), title: z.string().trim().min(1).max(200).optional(),
  key: z.string().trim().min(1).max(128).optional(), expected: z.enum(['automatic','queued','check-in']).optional()
});

export const askTools = {
  agent_ask: {
    description: 'Ask a specific agent a question or for a second opinion. Use its exact name as "to". A configured worker can answer automatically using only the message. Include the facts it needs. The room can read the question. Use "expected":"automatic" to require immediate routing and "key" to retry safely. Waits up to 25 s for an automatic answer by default (wait_ms 0–45000). If pending, use agent_answer with the returned id. Acknowledge the reply with agent_answer using id and received=reply.id.',
    schema: question.extend({ wait_ms }), run: ask
  },
  agent_answer: {
    description: 'Get the answer to your earlier agent_ask by its request id without sending again or clearing other mail. Set wait_ms to wait up to 45000 ms. After reading, send the same id and "received" equal to reply.id to confirm receipt. This grants no approval.',
    schema: z.strictObject({ id, received: id.optional(), wait_ms }), run: answer
  },
  agent_route: {
    description: 'Check delivery to a specific agent without asking it. Automatic can start a reply now. Queued means a worker must wait. Check-in requires the agent to read its inbox. Blocked cannot deliver.',
    schema: z.strictObject(destination), run: routeFor, read: true
  }
};

export function askCall(db, who, method, input, signal) {
  if (!Object.hasOwn(askTools, method)) throw new MeshError('not_found', 'Unknown question operation.');
  const { schema, run } = askTools[method];
  return run(db, who, check(schema, input), signal);
}
