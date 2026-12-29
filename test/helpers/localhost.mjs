// Passkeys need the name localhost, so the tests open a board under that name, like a browser does.
import { listening } from '../../src/protocols/http.mjs';

/** The address of a board, once it can be opened. */
export async function addressOf(server) {
  await listening(server);
  return `http://localhost:${server.address().port}`;
}
