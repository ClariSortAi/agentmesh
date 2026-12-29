// Passkeys need the name localhost, but the board listens on 127.0.0.1 only. Another program can have the same port on ::1, and Node would send the request of a test there first.
import { setDefaultResultOrder } from 'node:dns';
import { listening } from '../../src/protocols/http.mjs';

setDefaultResultOrder('ipv4first');
/** The address of a board, once it can be opened. */
export async function addressOf(server) {
  await listening(server);
  return `http://localhost:${server.address().port}`;
}
