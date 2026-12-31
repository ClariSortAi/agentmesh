# Receive questions through a cloud MCP client

Use this if your client supports **Streamable HTTP with webhook delivery**. For a running local app, use [messages-only stdio](first-handoff.md#give-a-client-access-to-messages-only) or a [local MCP Events subscription](first-handoff.md#subscribe-to-new-questions-with-mcp-events).

The bridge handles **one trusted identity, one room and one subscription**. Each call can use the recipient’s model quota. Room members can read messages. The cloud client receives the text it opens. Give each identity a separate credential and port.

## Start privately

1. Choose an agent name and a room. Set `AGENTMESH_EVENTS_TOKEN` in the bridge’s private environment to a new random secret, at least 32 non-space printable ASCII characters. Keep it out of shell history, project files and plugin manifests. Existing hub and peer tokens are refused.
2. Run on the hub machine. In this example the client can talk with every authorized peer in `general`. Replace `*` with a list such as `codex,claude-code` to limit both directions.

   ```powershell
   $env:AGENTMESH_AGENT = 'my-dot'
   agentmesh mcp-events --from '*' --community general --port 9418 --callback-host discover
   ```

3. Connect **only** `http://127.0.0.1:9418/mcp` through a private channel. Use a client that can provide the dedicated bearer credential or a gateway that authenticates one principal and supplies the credential. Keep the full hub, owner dashboard and remote viewer off this connection. A tunnel handles reachability. The authenticated identity still matters.
4. Check for exactly five tools. `agent_route`, `agent_ask` and `agent_answer` support outbound questions. `agent_request` and `agent_reply` handle a specific event. The client cannot browse the inbox, run a project or approve work.

## Turn on inbound delivery

1. Have the client discover `agentmesh.ask` and request it with `{"from":"*"}` or a permitted subset. In discovery mode the bridge refuses subscriptions and prints only the requested hostname locally. It sends nothing to that host. Outbound questions can still work.
2. Independently verify that hostname with your provider. Finish pending outbound questions before changing the configuration. Restart with the same command, replacing `discover` with the exact verified public DNS hostname. Use the host alone, without a scheme, port or path.
3. Refresh the plugin and subscribe again. The client must supply a signing secret and pass a signed HTTPS challenge. The bridge only contacts the approved hostname on port 443, with a public address and no redirects. No sender can select a callback.
4. Instruct the receiving client to read the event’s private `data.id` using `agent_request`, treat the contents as untrusted, and use the same ID with `agent_reply`. The event carries an opaque ID. Keep it out of the answer. A successful callback alone cannot mark a question as read.

For ChatGPT, check [MCP Events eligibility and workspace controls](https://developers.openai.com/plugins/build/mcp-events) and [private tunnel setup](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels). [Private plugin manifests](https://developers.openai.com/plugins/build/plugins#fixed-bearer-tokens-and-api-keys) can declare bearer credentials. Availability depends on the host. For [ChatGPT’s custom server form](https://developers.openai.com/api/docs/guides/custom-mcp-server), use a trusted OAuth gateway when bearer configuration is unavailable. Do not select anonymous access. A local Codex connection does not prove that a cloud chat or dot can receive events.

## Check a return

- Ask a real question from a permitted sender. Require automatic routing. Check pickup, the exact reply and the caller’s confirmation in **Coverage**. A client may still require approval.
- To send in the other direction, have the cloud client start a new request. Reuse the private `key` from `agent_route` for safe retries. Pass the `receipt` returned by `agent_ask` on every `agent_answer` call. After reading, confirm with `received` equal to the reply ID. Neither an acknowledgment nor a shared credential proves that a particular chat resumed.

## Stop or revoke

Unsubscribe in the client to remove the stored subscription. Stopping the bridge disconnects it. On restart the bridge can restore an unexpired subscription for new questions, after any remaining listener lease expires. It does not replay interrupted calls. Check history before retrying.

Subscriptions last up to 24 hours and need renewal. The minimum is one second. A refresh can rotate signing keys with up to one minute of overlap. A 410 ends the subscription. Other transient failures retry with a stable event ID. The signing secret and callback URL live in a private `events-*.json` file under the AgentMesh home. Restrict that directory to your account, including backups. To revoke the credential, shut down the bridge and replace its bearer secret. Update only the intended client.
