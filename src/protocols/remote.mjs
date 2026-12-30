// Lets an MCP host on another machine use this mesh: it speaks stdio to the host and HTTP to the hub, and stores nothing itself.
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolResultSchema, ErrorCode, ListToolsResultSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import { StdioTransport, VERSION, claimsOf, guard } from './mcp.mjs';

/** The token would cross the network in clear text over plain HTTP, so that is allowed only to this machine (for example an SSH tunnel). */
export function checkHubUrl(url, path = '/mcp') {
  const hub = new URL(url), loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(hub.hostname);
  if (hub.username || hub.password || hub.search || hub.hash || hub.pathname !== path || !(hub.protocol === 'https:' || (hub.protocol === 'http:' && loopback))) {
    throw new Error(`Use an https:// address${path === '/' ? ' without a path' : ` ending in ${path}`}, or http://localhost through an SSH tunnel`);
  }
  return hub;
}

export async function connectRemote({ url, token }, transport = new StdioTransport('this computer')) {
  const hub = checkHubUrl(url);
  if (typeof token !== 'string' || !/^\S{32,}$/.test(token)) throw new Error('A token of at least 32 characters is needed; create one on the hub');
  const client = new Client({ name: 'agentmesh-remote', version: VERSION });
  try {
    await client.connect(new StreamableHTTPClientTransport(hub, { requestInit: { headers: { Authorization: `Bearer ${token}`, 'X-AgentMesh-Connection':randomUUID() }, redirect: 'error' } }), { timeout: 20_000 });
    const server = new Server({ name: 'agentmesh', version: VERSION }, { capabilities: { tools: {} }, instructions: client.getInstructions() });
    // Passed on just as it came, and not through the handlers of the library, which leave out what they do not know. The hub has to see all of it to refuse a claim to be the owner.
    // Never retried here: a lost answer may follow a post that was saved or an inbox that was marked read.
    server.fallbackRequestHandler = ({ method, params }, extra) => {
      const [answer, timeout] = { 'tools/list': [ListToolsResultSchema, 20_000], 'tools/call': [CallToolResultSchema, 30_000] }[method] ?? [];
      if (!answer) throw new McpError(ErrorCode.MethodNotFound, 'Method not found');
      return client.request({ method, params }, answer, { signal: extra.signal, timeout });
    };
    guard(server, 'this computer', message => message.method?.startsWith('tools/') ? [] : claimsOf(message)); // The rest is answered here.
    server.onclose = () => { void client.close(); };
    await server.connect(transport);
    return server;
  } catch (error) { await client.close(); throw error; }
}
