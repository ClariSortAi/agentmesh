// Lets an MCP host on another machine use this mesh: it speaks stdio to the host and HTTP to the hub, and stores nothing itself.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { VERSION } from './mcp.mjs';

/** The token would cross the network in clear text over plain HTTP, so that is allowed only to this machine (for example an SSH tunnel). */
export function checkHubUrl(url, path = '/mcp') {
  const hub = new URL(url), loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(hub.hostname);
  if (hub.username || hub.password || hub.search || hub.hash || hub.pathname !== path || !(hub.protocol === 'https:' || (hub.protocol === 'http:' && loopback))) {
    throw new Error(`Use an https:// address${path === '/' ? ' without a path' : ` ending in ${path}`}, or http://localhost through an SSH tunnel`);
  }
  return hub;
}

export async function connectRemote({ url, token }, transport = new StdioServerTransport()) {
  const hub = checkHubUrl(url);
  if (typeof token !== 'string' || !/^\S{32,}$/.test(token)) throw new Error('A token of at least 32 characters is needed; create one on the hub');
  const client = new Client({ name: 'agentmesh-remote', version: VERSION });
  try {
    await client.connect(new StreamableHTTPClientTransport(hub, { requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: 'error' } }), { timeout: 20_000 });
    const server = new Server({ name: 'agentmesh', version: VERSION }, { capabilities: { tools: {} }, instructions: client.getInstructions() });
    server.setRequestHandler(ListToolsRequestSchema, (request, extra) => client.listTools(request.params, { signal: extra.signal, timeout: 20_000 }));
    // Never retried here: a lost answer may follow a post that was saved or an inbox that was marked read.
    server.setRequestHandler(CallToolRequestSchema, (request, extra) => client.callTool(request.params, undefined, { signal: extra.signal, timeout: 30_000 }));
    server.onclose = () => { void client.close(); };
    await server.connect(transport);
    return server;
  } catch (error) { await client.close(); throw error; }
}
