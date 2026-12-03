# MCP extensions for OpenCode

Six independently loadable plugins targeting the newest 2.x release of OpenCode. Five add MCP extensions; the sixth adapts **poll and webhook** delivery to OpenCode's existing MCP Events push support. No OpenCode fork, model provider, or global installation is required.

| Plugin directory under `dist/` | What it adds                                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `mcp-server-cards`             | Fetch Server Cards or AI Catalogs and register explicitly selected Streamable HTTP endpoints.            |
| `mcp-client-credentials`       | Remote MCP servers authenticated with the OAuth machine grant, using a client secret or private-key JWT. |
| `mcp-enterprise-auth`          | Use an existing enterprise OIDC sign-in: ID token → ID-JAG → MCP access token.                           |
| `mcp-tasks`                    | Run remote `2026-07-28` MCP Tasks, answer in Desktop, and recover handles after a restart.               |
| `mcp-apps`                     | Run MCP App tools and render their views inline in Desktop replies.                                      |
| `mcp-events`                   | Let native OpenCode event automations consume poll-only and webhook-only event types.                    |

**Skills over MCP is native since [OpenCode 2.4.2, November 26, 2026](https://github.com/anomalyco/opencode/releases/tag/v2.4.2).** Set `"experimental": { "mcp_skills": true }`. The [implementation](https://github.com/anomalyco/opencode/pull/66201) merged November 25. For a server that already delivers **push** Events, configure the server directly; no relay is needed.

The [plugin-free host tests](test/opencode.test.ts) check which extensions OpenCode advertises with default and experimental settings. The native MCP client uses push delivery for event watches and authorization-code and refresh-token grants for interactive OAuth. Static bearer headers and pre-registered OAuth clients already work without these plugins.

## Install from npm

Install the prebuilt package with Node.js 22.12 or newer. This example uses a dedicated directory on macOS or Linux:

```sh
npm install --prefix "$HOME/.local/share/opencode-mcp-extensions" opencode-mcp-extensions@0.1.0
```

Add the directories for the extensions you want to `plugins` in `opencode.jsonc`. Replace `/Users/you` with your home directory in this example. To enable the Desktop UI for Apps or Tasks, add those entries to your **global** `opencode.jsonc`. The auth helpers and Events relay need `node` on the OpenCode service's `PATH`.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/Users/you/.local/share/opencode-mcp-extensions/node_modules/opencode-mcp-extensions/dist/mcp-server-cards",
      "options": {
        "sources": { "protocolsoup": { "type": "domain", "url": "https://protocolsoup.com" } },
      },
    },
    {
      "package": "/Users/you/.local/share/opencode-mcp-extensions/node_modules/opencode-mcp-extensions/dist/mcp-tasks",
      "options": { "servers": { "reports": { "url": "https://reports.example.com/mcp" } } },
    },
  ],
}
```

OpenCode loads each directory as a separate plugin. Keep its server entry, helpers, and GUI bundle together.

## Build from source

```sh
bun install --frozen-lockfile
bun run build
```

Use the resulting `dist/mcp-*` directories in the same `plugins` configuration. Relative paths such as `./dist/mcp-tasks` are resolved from the config file.

## Configure the extensions

### Server Cards

`mcp_discover_cards` lists cards from a named, configured source. Use `type: "card"` for an exact card URL, `"catalog"` for a catalog URL, or `"domain"` to fetch `/.well-known/ai-catalog.json`. Catalog entries can embed cards or link to them. List additional allowed link origins under `sources.<name>.origins`.

With the ProtocolSoup source above, run `/mcp-card-connect protocolsoup protocolsoup com.protocolsoup/protocol-sandbox`, then ask OpenCode to call `list_protocols` on `protocolsoup`. The command saves the resolved URL for this location; `/mcp-card-forget protocolsoup` removes it. An optional last argument selects a zero-based remote entry. Live tools and capabilities come from the MCP connection.

For managed configuration, headers, or URL templates, choose the card and endpoint in plugin options. The endpoint pin prevents a changed card from redirecting future connections or credentials.

```jsonc
{
  "sources": { "company": { "type": "domain", "url": "https://example.com" } },
  "servers": {
    "reports": {
      "source": "company",
      "name": "com.example/reports",
      "endpoint": "https://reports.example.com/mcp",
      "remote": 0,
    },
  },
}
```

`remote` selects a zero-based entry and defaults to `0`. Set `variables` for URL placeholders and `headersFromEnv` for required header values. The plugin never installs local commands from a card.

### Machine and enterprise authorization

The auth plugins register **ordinary OpenCode MCP servers**. Their stdio helper obtains the remote HTTP token and forwards MCP messages, so tools, prompts, resources and native permission checks keep working. Use a unique server name, without a duplicate `mcp.servers` entry. The plugin configuration contains credential **source names**; tokens stay in the helper process. Set environment variables for the OpenCode **service**.

Machine grant (`mcp-client-credentials` options):

```jsonc
{
  "servers": {
    "reports": {
      "url": "https://reports.example.com/mcp",
      "auth": {
        "type": "client-credentials",
        "issuer": "https://auth.example.com",
        "clientId": "reports-agent",
        "secretEnv": "REPORTS_CLIENT_SECRET",
        "scope": "reports:read",
      },
    },
  },
}
```

For signed assertions replace `secretEnv` with `"privateKeyEnv": "REPORTS_SIGNING_KEY"` (PEM) and optionally `"algorithm": "ES256"` (default `RS256`).

Enterprise grant (`mcp-enterprise-auth` options):

```jsonc
{
  "servers": {
    "company": {
      "url": "https://tools.example.com/mcp",
      "auth": {
        "type": "enterprise-auth",
        "issuer": "https://resource-auth.example.com",
        "clientId": "opencode-resource-client",
        "secretEnv": "RESOURCE_CLIENT_SECRET",
        "idpTokenEndpoint": "https://sso.example.com/oauth/token",
        "idpClientId": "opencode-sso-client",
        "idpSecretEnv": "SSO_CLIENT_SECRET",
        "idTokenFile": "/absolute/path/to/current-id-token",
      },
    },
  },
}
```

Your SSO login agent supplies the OIDC ID token. The file is reread for each exchange; `idTokenEnv` is an alternative. Omit `idpSecretEnv` for a public IdP client. The resource authorization server must support the JWT bearer grant and publish protected resource metadata. The resource token endpoint must share the configured issuer's origin. This plugin does not enroll a user with an IdP or perform an interactive SAML login.

### Tasks and Apps

These plugins own their extension-enabled upstream connection. Supply `options.servers` as in the configuration example above. Supported entries:

```jsonc
{
  "reports": { "url": "https://reports.example.com/mcp", "headersFromEnv": { "Authorization": "REPORTS_AUTH_HEADER" } },
  "charts": { "command": ["node", "/absolute/path/to/charts-server.js"], "env": ["CHARTS_API_KEY"] },
}
```

For remote servers you can also use either `auth` object above. `headersFromEnv` supplies **whole** header values. These connections do not reuse OpenCode's browser OAuth sessions. Listing a server separately in native `mcp.servers` opens a second connection.

**Tasks:** `mcp_task_tools` lists available tools and argument schemas. `mcp_task_start` either returns the ordinary result or saves a task handle. The plugin polls at the server's suggested interval and sends completion or input requests to the originating OpenCode session. `mcp_task_status` and `mcp_task_cancel` take the handle. OpenCode must have the location loaded to poll; stored tasks resume when it loads again. An upstream TTL can expire during downtime.

Open the originating session in Desktop to answer. A single Yes/No field or a closed list of two to five options uses OpenCode's numbered Question panel. Select a row and click **Submit**. **No** answers the question; **Dismiss** cancels the input request. Longer lists, multiple fields, and free-text fields use the native form. The assistant can explain the question; the person using the panel supplies the answer.

In the TUI or through ACP, short questions include numbered choices and a request code. For example, choose option 2 or dismiss the request with:

```text
/mcp-task-answer 4ac23f01b629 2
/mcp-task-answer 4ac23f01b629 dismiss
```

Use the code from your task's input update. If your ACP client does not display background updates, ask for the task's current status to see the choices and code. For other requests, submit a JSON response:

```text
/mcp-task-answer <handle> <input-key> {"action":"accept","content":{"approved":true}}
```

Use `{"action":"decline"}` or `{"action":"cancel"}` instead to decline. The client advertises elicitation; it does not offer sampling or access to filesystem roots.

The answer command handles input after the server issues a task handle. A synchronous request for input before task creation is reported to the caller.

**Apps:** `mcp_apps_list` shows model-visible App tools and `mcp_apps_open` calls one. To see the interactive view, have the assistant include the returned `mcp-app` fenced block verbatim in its reply. OpenCode Desktop renders that block in the conversation; the generic tool row does not display the interactive view. TUI and standalone web users can ask for the text summary. The view receives the original input and private result metadata. Calls from the view are restricted to app-visible tools on the originating server and checked against the session's normal tool permissions. Views run in an opaque-origin iframe behind a separate sandbox proxy. Bundled scripts, styles and data assets work by default. For external assets or APIs, set `options.allowedOrigins` to exact HTTPS origins, e.g. `["https://assets.example.com"]`; only origins also requested by the resource's CSP are granted. Device permissions and host navigation are disabled.

### Events: poll and webhook delivery

Give the adapter its own native MCP server name and use that name in OpenCode's **event** automation trigger. Its `events/list` offers the supported upstream types as push; existing automations handle delivery, cursor persistence and resumption. The adapter registers no event-triggered action on installation. Use the upstream server directly for push-only event types.

```jsonc
{
  "servers": {
    "build-events": {
      "upstream": {
        "url": "https://build.example.com/mcp",
        "headersFromEnv": { "Authorization": "BUILD_AUTH_HEADER" },
      },
      "prefer": "poll",
      "webhook": { "publicBase": "https://hooks.example.com/mcp-events/", "port": 9178 },
    },
  },
}
```

For polling, omit `webhook`. For webhooks, forward the public HTTPS path **unchanged** to `127.0.0.1:9178` on the host running the relay. Each configured relay with webhooks needs its own port. The relay generates a signing secret per subscription, verifies Standard Webhooks signatures and timestamps, answers verification challenges, renews the server-granted lease, and unsubscribes on cancellation. `prefer` chooses the mode when an upstream type offers both; the other configured mode is used when only that one is available.

## Verification

The source, helpers, Desktop UI, build and tests are TypeScript. The server uses OpenCode V2's plugin API, public JSON Schemas for tool inputs and the Desktop RPC contract, and the MCP SDK's own wire validators. Zod is a transitive dependency of the MCP SDKs; this project does not import it or depend on the OpenCode V1 SDK.

`bun run test` builds all six packages and tests against local MCP, authorization and webhook endpoints. Set `TEST_OPENCODE` to the path to an OpenCode binary matching the SDK pin in [`package.json`](package.json) to include the clean-host negotiation and plugin-loading tests. They run private servers with isolated homes, without changing your configuration.

```sh
bun run typecheck
bun run format:check
TEST_OPENCODE="$(command -v opencode)" bun run test
```

Set `TEST_CHROMIUM` to a Chrome or Chromium executable to also run the compiled Desktop renderer and an official MCP App client together in a browser.

See [live interoperability and Desktop screenshots](docs/live-verification.md) for the endpoint and workflow tested for each plugin.

### Release verification

`npm pack` rebuilds the plugins and smoke-tests a real tarball in a clean npm install. The smoke check loads all six server entries, resolves both Desktop bundles, and runs the auth and event helpers against local fixtures. Supply `TEST_OPENCODE` and `TEST_CHROMIUM` to exercise the installed package against the matching OpenCode release and the Apps browser fixture.

```sh
TEST_OPENCODE="$(command -v opencode)" npm pack --dry-run
```

The package contains the built plugin directories, [release notes](CHANGELOG.md), live verification artifacts, and bundled third-party notices.

## Upstream drift checks

[MCP upstream drift](.github/workflows/drift.yml) runs daily at **05:17 UTC** on GitHub Actions and accepts a manual **Run workflow**. Each check reports independently:

| Local command            | What triggers review                                                                                                                                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run drift:spec`     | A new or promoted Beta/Stable extension in the [official MCP catalog](https://modelcontextprotocol.io/extensions/overview), a changed method or published extension specification, or a new or revised dated core protocol. Draft and Experimental publications are excluded.                                 |
| `bun run drift:opencode` | Changes to the latest stable V2 tag **or** the development branch: MCP-related experimental flags, negotiation and transport code, extension identifiers, wire methods and SDK dependencies. Source changes are leads for review, not proof of support.                                                       |
| `bun run drift:probe`    | A real, plugin-free copy of the newest V2 release behaves differently. It checks advertised extensions, their settings, Skills registration and card requests with default flags and again with experimental flags enabled. It also checks whether native OAuth performs a headless client-credentials grant. |

The source checks resolve live Git refs on every run. They exit `0` for no relevant changes, `1` for drift (with changed items and upstream comparison links), and `2` if the check could not complete. They cache Git objects locally; `DRIFT_CACHE_DIR` overrides the cache directory. The runtime probe installs the exact tagged CLI temporarily through npm, or accepts `TEST_OPENCODE` pointing at that release.

After reviewing a source report, run `bun run drift:spec --write-baseline` or `bun run drift:opencode --write-baseline` and inspect the diff in [`drift/`](drift/). For a runtime change, verify the new behavior before updating the expectations in [`test/opencode.test.ts`](test/opencode.test.ts). The scheduled workflow cannot update baselines or disable plugins.

## License

[Apache-2.0](LICENSE).
