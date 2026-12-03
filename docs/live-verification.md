# Live interoperability and Desktop screenshots

Tested December 3, 2026 on macOS with the [OpenCode Desktop 2.4.4](https://github.com/anomalyco/opencode/releases/tag/v2.4.4) release renderer and sidecar in an isolated profile. A scripted local model selected the tools and echoed the App fences. The MCP requests, tool results, rendered Apps, and automation runs were real.

| Plugin                   | Endpoint                                                                                                                      | Verified workflow                                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp-server-cards`       | [Public ProtocolSoup catalog](https://protocolsoup.com/.well-known/ai-catalog.json)                                           | Read the published card, connected its endpoint with `/mcp-card-connect`, then called `list_protocols` through OpenCode.                      |
| `mcp-apps`               | [Official hosted examples](https://github.com/modelcontextprotocol/ext-apps/tree/main/examples)                               | Opened Scenario Modeler and System Monitor inline; changed the projection, then checked remote metric refresh and Stop.                       |
| `mcp-tasks`              | Local [MCP Everything](https://www.npmjs.com/package/@modelcontextprotocol/server-everything/v/2.4.0) reference server, 2.4.0 | Started `simulate-research-query`, waited for clarification, answered in Desktop, and received the simulated report in the same session.      |
| `mcp-events`             | MCP Everything `clock-tick` and a loopback webhook-only fixture                                                               | Both the polling relay and the signed webhook relay fired native OpenCode automations and prompted their target sessions.                     |
| `mcp-client-credentials` | Loopback OAuth and protected MCP fixture                                                                                      | Exchanged a client secret for an access token and called a protected tool. The automated suite also covers private-key JWT and token renewal. |
| `mcp-enterprise-auth`    | Loopback enterprise IdP, OAuth and protected MCP fixture                                                                      | Exchanged an ID token for an ID-JAG, exchanged it for an MCP access token, and called a protected tool.                                       |

The OAuth and webhook fixtures use disposable credentials. Crevio’s authenticated endpoint returned HTTP 401 without an account; Tasks and webhook delivery were verified against the reference server and fixture above.

## Apps: interactive views inside a reply

Load `mcp-apps` in global `opencode.jsonc`. The hosted server URLs are:

- Scenario Modeler: `https://example-server.modelcontextprotocol.io/scenario-modeler/mcp`
- System Monitor: `https://example-server.modelcontextprotocol.io/system-monitor/mcp`

Ask the assistant to open a view and include the returned `mcp-app` fenced block verbatim in its reply. In the Scenario Modeler, moving **Growth Rate** from 5% to 20% changed projected end MRR from **$63.4K to $329K**.

![OpenCode Desktop showing the hosted SaaS Scenario Modeler at 5% growth and $63.4K projected end MRR](screenshots/01-scenario-modeler.png)

- [Scenario Modeler after moving the growth slider](screenshots/02-scenario-interaction.png)
- [System Monitor receiving updated CPU and memory readings](screenshots/03-system-monitor.png)

## Tasks: answer a clarification and receive the result

The reference server paused its simulated research to ask which meaning of “Python” to use. OpenCode displayed all three choices directly in the Question panel. Selecting **Python programming language** and clicking **Submit** resumed the work; the report appeared in the same session.

- [Question panel with Python programming language selected](screenshots/04-task-input.png)
- [Completion update and the returned report](screenshots/05-task-completed.png)
- [Yes/No question from a local fixture](screenshots/08-task-yes-no.png): **No** sends `false`; **Dismiss** cancels the input request.

## Events: native automations

Both event watches show **Last output** after OpenCode prompts the target session. The poll relay read MCP Everything’s `clock-tick`; the webhook relay verified and forwarded a signed deployment event from the local fixture.

- [Clock tick received via polling](screenshots/06-event-poll.png)
- [Deployment notification received via signed webhook](screenshots/07-event-webhook.png)
