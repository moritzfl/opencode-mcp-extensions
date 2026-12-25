# MCP extensions for OpenCode

[![Latest npm version](https://img.shields.io/npm/v/opencode-mcp-extensions?logo=npm&label=latest)](https://www.npmjs.com/package/opencode-mcp-extensions)
[![npm downloads](https://img.shields.io/npm/dt/opencode-mcp-extensions?logo=npm&label=downloads)](https://www.npmjs.com/package/opencode-mcp-extensions)
[![GitHub stars](https://img.shields.io/github/stars/moritzfl/opencode-mcp-extensions?style=flat&logo=github&label=stars)](https://github.com/moritzfl/opencode-mcp-extensions/stargazers)

Five configurable MCP extensions for OpenCode 2.6.3 and newer, including **poll and webhook** delivery for OpenCode's
native MCP Events support and a native Psychoscript Tasks panel for Desktop.

## What this plugin adds

| Option key           | What it adds                                                                                             |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| `server-cards`       | Fetch Server Cards or AI Catalogs and register explicitly selected Streamable HTTP endpoints.            |
| `client-credentials` | Remote MCP servers authenticated with the OAuth machine grant, using a client secret or private-key JWT. |
| `enterprise-auth`    | Use an existing enterprise OIDC or SAML sign-in: identity assertion → ID-JAG → MCP access token.         |
| `tasks`              | Run remote `2026-07-28` MCP Tasks, answer in Desktop, and recover handles after a restart.               |
| `events`             | Let native OpenCode event automations consume poll-only and webhook-only event types.                    |

## Native MCP extensions in OpenCode

As soon as OpenCode ships a complete implementation of an
[MCP extension](https://modelcontextprotocol.io/extensions/overview) out of the box, this plugin drops its own
implementation. Where native support is partial, the plugin covers only the missing functionality.

| Extension       | First OpenCode release                                                                                             | Native support in OpenCode 2.6.6                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| MCP Events      | [2.3.0](https://github.com/anomalyco/opencode/releases/tag/v2.3.0) (2026-11-13)                                    | **Push only**, enabled by default. Poll and webhook delivery require the [Events adapter](#events-poll-and-webhook-delivery). |
| Skills over MCP | [2.4.2](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/schema/src/config/flag.ts#L27-L28) (2026-11-26) | **Enabled by default.** Loads skills as `<server>:<skill>`; no experimental flag is required.                                 |
| MCP Apps        | [2.5.0](https://github.com/anomalyco/opencode/releases/tag/v2.5.0) (2026-12-09)                                    | Experimental. Set `experimental.mcp_apps` to `true` for interactive tool views in Desktop.                                    |

## Install from npm

Add the package to `opencode.jsonc`. Use the global config (`~/.config/opencode/opencode.jsonc`) for the Tasks panel
across projects or on Desktop 2.6.3. Desktop 2.6.4 and newer also load the panel from an open local project's config. If
both configs list the plugin, the global entry takes precedence for the UI. To load the panel from a remote OpenCode
server, use 2.6.6 or newer on both Desktop and the server.

```json
{
  "plugins": [{ "package": "opencode-mcp-extensions@latest" }]
}
```

OpenCode installs the package and [follows npm updates](https://opencode.ai/docs/plugins#manage) with `@latest`. Replace
`latest` with an exact published version to pin it. Installing alone opens no MCP connections and starts no relays.
Configured auth helpers and Events relays need Node.js 22.12 or newer on the OpenCode service's `PATH`.

## Configure the extensions

Put each extension's settings under its key in `options`. Omitted extensions use empty settings. Set a key to `false` to
disable that extension. To hide the Tasks panel, set `tasks: false` in the entry Desktop loads.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-mcp-extensions@latest",
      "options": {
        "server-cards": {
          "sources": { "protocolsoup": { "type": "domain", "url": "https://protocolsoup.com" } },
        },
        "tasks": { "servers": { "reports": { "url": "https://reports.example.com/mcp" } } },
        "events": false,
      },
    },
  ],
}
```

### Extension status

`mcp_extensions_status` reports which extensions loaded, were disabled, or failed. It also checks configured credential
sources and SSO cache state without returning secrets. Call it with `{"probe": true}` to test live MCP connections; the
TUI and ACP fallback is `/mcp-status probe`. The Tasks probe uses the same capabilities as normal use and reports
unsupported protocol revisions or a lack of model-visible tools. Live probes can start configured local MCP commands to
negotiate and list tools; they do not call the tools or start interactive sign-in. A failed extension does not prevent
the others from loading.

### Server Cards

`mcp_discover_cards` lists cards from a named, configured source. Use `type: "card"` for an exact card URL, `"catalog"`
for a catalog URL, or `"domain"` to fetch `/.well-known/ai-catalog.json`. Catalog entries can embed cards or link to
them. List additional allowed link origins under `sources.<name>.origins`.

With the ProtocolSoup source above, run `/mcp-card-connect protocolsoup protocolsoup com.protocolsoup/protocol-sandbox`,
then ask OpenCode to call `list_protocols` on `protocolsoup`. The command saves the resolved URL for this location;
`/mcp-card-forget protocolsoup` removes it. An optional last argument selects a zero-based remote entry. Live tools and
capabilities come from the MCP connection.

For managed configuration, headers, or URL templates, choose the card and endpoint under `options.server-cards`. The
endpoint pin prevents a changed card from redirecting future connections or credentials.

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

`remote` selects a zero-based entry and defaults to `0`. Set `variables` for URL placeholders and `headersFromEnv` for
required header values. The plugin never installs local commands from a card. Model-visible discovery output omits
`value` and `default` for inputs marked `isSecret`; supply those values through the approved environment or
configuration references instead.

### Machine and enterprise authorization

OpenCode supports interactive OAuth and static bearer headers directly.

The auth extensions register **ordinary OpenCode MCP servers**. Their stdio helper obtains the remote HTTP token and
forwards MCP messages, so tools, prompts, resources and native permission checks keep working. Use a unique server name,
without a duplicate `mcp.servers` entry. The plugin configuration contains credential **source names**; tokens stay in
the helper process. Set environment variables for the OpenCode **service**. If a referenced environment variable is
absent, the plugin checks the OS keychain under service `opencode-mcp-extensions` and account `secret:<VARIABLE_NAME>`.
Environment variables win when both exist.

Machine grant (`options.client-credentials`):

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

For signed assertions replace `secretEnv` with `"privateKeyEnv": "REPORTS_SIGNING_KEY"` (PEM) and optionally
`"algorithm": "ES256"` (default `RS256`).

Enterprise grant (`options.enterprise-auth`):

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

Your SSO login agent supplies the OIDC ID token. The file is reread for each exchange; `idTokenEnv` is an alternative.
Omit `idpSecretEnv` for a public IdP client. The resource authorization server must support the JWT bearer grant and
publish protected resource metadata. The resource token endpoint must share the configured issuer's origin.

For a browser sign-in handled by the plugin, replace the ID token source with `idpLogin`:

```jsonc
{
  "idpTokenEndpoint": "https://sso.example.com/oauth/token",
  "idpClientId": "opencode-sso-client",
  "idpSecretEnv": "SSO_CLIENT_SECRET",
  "idpLogin": {
    "issuer": "https://sso.example.com",
    "scope": "openid offline_access",
  },
}
```

The first exchange opens the IdP's OpenID Connect authorization page and receives the code on an HTTP loopback redirect.
Configure `idpLogin.redirectUri` when the IdP requires an exact pre-registered URI. ID and refresh tokens are cached
under the user cache directory (`$XDG_CACHE_HOME/opencode-mcp-extensions`, or the platform equivalent) with owner-only
permissions; later connections refresh silently. The scope must include `openid`, and `offline_access` enables refresh
tokens. This signs in an existing IdP account; it does not create IdP accounts or register the IdP client. Use
`acrValues`, `loginHint`, `prompt` and `maxAge` in `idpLogin` when the IdP needs a specific authentication context or
account hint. Set `"mode": "device"` for headless or SSH hosts; the plugin prints the verification URL and code and
polls the token endpoint using PKCE. The SSO cache uses an OS keychain key with an encrypted cache file by default; set
`idpLogin.cache` to `keychain` to require it, or `file` for the legacy plaintext file. On Linux, Secret Service can be
provided by KeePassXC. Omit `idpClientId` to use dynamic client registration when the IdP publishes a registration
endpoint; dynamic registration requires browser mode. An HTTPS `idpClientId` can be a Client ID Metadata Document URL
when the IdP supports that form of client identity. See [the keychain research](docs/keychain.md) for the KeePass and
platform details.

For a SAML-only IdP, use the browser POST flow:

```jsonc
{
  "idpTokenEndpoint": "https://idp.example.com/token",
  "idpClientId": "opencode-saml-client",
  "idpSecretEnv": "SSO_CLIENT_SECRET",
  "idpLogin": {
    "mode": "saml",
    "issuer": "https://idp.example.com",
    "entryPoint": "https://idp.example.com/saml/sso",
    "idpEntityId": "https://idp.example.com",
    "certificateFile": "/absolute/path/idp-signing-cert.pem",
    "spEntityId": "https://opencode.example.com/mcp-saml",
    "acsUrl": "http://127.0.0.1:53682/saml/acs",
  },
}
```

Register the SP entity ID and ACS URL with the IdP. The ACS URL must be HTTP loopback; set a fixed port when the IdP
requires an exact URL. The plugin validates the signed assertion, exchanges the bare assertion for a refresh token, then
exchanges that refresh token for the ID-JAG. `wantAssertionsSigned` defaults to `true`; set it to `false` only with
`wantAuthnResponseSigned: true`. `validateInResponseTo` defaults to `always`; use `ifPresent` or `never` only for an IdP
that cannot preserve the request ID. For encrypted assertions, set `decryptionKeyFile` or `decryptionKeyEnv` to the SP
private key.

Run `/mcp-sso-login [server]` in a session before using an interactive SSO server. Automatic connections and live probes
reuse or silently refresh cached credentials; they do not open a browser. Use `/mcp-sso-logout [server]` to remove the
cached identity, and `/mcp-status probe` to check the connection. If a native MCP connection is still offline after
sign-in, reconnect it from `/mcps`. Omit the server name when there is only one interactive SSO target. Use
`tasks/<server>` or `events/<server>` to qualify those targets when names overlap.

The cache is scoped to the IdP issuer, token endpoint, client ID, login flow, sign-in scope, and authentication policy,
including `acrValues`, `loginHint`, `prompt`, `maxAge`, and SAML validation settings. Changing those policies requires a
fresh sign-in; changing only the storage preference does not. Upgrading from a build that omitted policy fields from the
cache key can therefore require one fresh sign-in when those options are set. Older entries are left untouched.

### Tasks

The Tasks extension owns its upstream connections. Configure remote endpoints or local commands under
`options.tasks.servers`:

```jsonc
{
  "reports": { "url": "https://reports.example.com/mcp", "headersFromEnv": { "Authorization": "REPORTS_AUTH_HEADER" } },
  "charts": { "command": ["node", "/absolute/path/to/charts-server.js"], "env": ["CHARTS_API_KEY"] },
}
```

For remote servers you can also use either `auth` object above. `headersFromEnv` supplies **whole** header values. These
connections do not reuse OpenCode's browser OAuth sessions. Listing a server separately in native `mcp.servers` opens a
second connection.

`mcp_task_tools` lists available tools and argument schemas. `mcp_task_start` either returns the ordinary result or
saves a task handle. The plugin polls at the server's suggested interval and sends completion or input requests to the
originating OpenCode session. `mcp_task_status` and `mcp_task_cancel` take the handle. OpenCode must have the location
loaded to poll; stored tasks resume when it loads again. Acknowledged answers stay answered even if the server briefly
still reports the same question after a restart. An upstream TTL can expire during downtime. Use **Open MCP Tasks** in
the command palette or the **+** panel menu to see running tasks. **Go to questions** focuses the question area;
**Request cancellation** stays visible until the server reports a terminal state.

Open the originating session in Desktop 2.6.3 or newer to answer. A single Yes/No field or a closed list of two to five
options uses OpenCode's native question dock. **No** preserves a `false` answer; **Dismiss** cancels the input request.
Longer lists, multiple fields, and free-text fields use the native form. The assistant can explain the question; the
person using the panel supplies the answer. The Tasks panel and forms follow the routed session's server and workspace,
and an offline window does not issue sync requests.

In the TUI or through ACP, short questions include numbered choices and a request code. For example, choose option 2 or
dismiss the request with:

```text
/mcp-task-answer 4ac23f01b629 2
/mcp-task-answer 4ac23f01b629 dismiss
```

Use the code from your task's input update. If your ACP client does not display background updates, ask for the task's
current status to see the choices and code. For other requests, submit a JSON response:

```text
/mcp-task-answer <handle> <input-key> {"action":"accept","content":{"approved":true}}
```

Use `{"action":"decline"}` or `{"action":"cancel"}` instead to decline. The client advertises elicitation; it does not
offer sampling or access to filesystem roots.

The answer command handles input after the server issues a task handle. A synchronous request for input before task
creation is reported to the caller.

![OpenCode 2.6.3 Tasks panel and three-choice Python question, using fixture data](docs/screenshots/04-task-input.png)

<details>
<summary>Task completion and Yes/No screenshots</summary>

![Completed research task and its visible report in the originating conversation, using fixture data](docs/screenshots/05-task-completed.png)

![Yes/No question dock with No highlighted and a separate dismiss control, using fixture data](docs/screenshots/08-task-yes-no.png)

</details>

### Events: poll and webhook delivery

Under `options.events`, give the adapter its own native MCP server name and use that name in OpenCode's **event**
automation trigger. Its `events/list` offers the supported upstream types as push; existing automations handle delivery,
cursor persistence and resumption. The adapter registers no event-triggered action on installation. Use the upstream
server directly for push-only event types. `/mcp-status probe` connects to each upstream and reports its event types and
delivery modes; relay status also shows webhook verification and the last delivered event.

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

For polling, omit `webhook`. For webhooks, forward the public HTTPS path **unchanged** to `127.0.0.1:9178` on the host
running the relay. Each configured relay with webhooks needs its own port. The relay generates a signing secret per
subscription, verifies Standard Webhooks signatures and timestamps, answers verification challenges, renews the
server-granted lease, and unsubscribes on cancellation. `prefer` chooses the mode when an upstream type offers both; the
other configured mode is used when only that one is available.

<details>
<summary>Native OpenCode Automation fixtures: poll and webhook event triggers</summary>

![Native Automations detail for a poll-relay clock.tick fixture](docs/screenshots/06-event-poll.png)

![Native Automations detail for a webhook-relay deployment.complete fixture](docs/screenshots/07-event-webhook.png)

</details>

## Verification

`bun run test` builds the plugin and tests against mocked MCP, authorization, and webhook endpoints on loopback. The
Desktop tests evaluate the built CommonJS bundle with host mocks for signals, timers, routed sessions, native forms, and
UI nodes; no browser or DOM is involved. Set `TEST_OPENCODE` to an OpenCode binary matching the SDK version in
[`package.json`](package.json) to also test on a clean host. Set `TEST_KEYCHAIN=1` to run the native OS keychain probe;
CI does this on macOS, Windows, and Linux with Secret Service.

```sh
bun run typecheck
bun run format:check
TEST_OPENCODE="$(command -v opencode)" bun run test
```

On Linux x64 or arm64, `bun run smoke:desktop` verifies the feed-pinned AppImage's size and SHA-256, then opens the
Tasks panel in native Desktop and checks its log, element tree, accessibility tree, and PNG. Set `TEST_OPENCODE_DESKTOP`
to reuse an existing AppImage, or `TEST_DESKTOP_SMOKE_KEEP=1` to retain capture evidence. macOS verification uses the
same flags against a checksum-verified, read-only mounted DMG. `bun run smoke:desktop --fetch` only downloads the
AppImage; Copilot's setup steps use it, because its firewall blocks the download during a drift audit.

### Release verification

`npm pack` rebuilds and smoke-tests a real tarball. With `TEST_OPENCODE`, a clean host installs it by name from a local
npm registry fixture, checks per-extension options and the Psychoscript manifest descriptor, runs the CommonJS tests
against the packed files, and exercises `@latest` and an exact pin.

```sh
TEST_OPENCODE="$(command -v opencode)" npm pack --dry-run
bun run smoke:desktop # Linux x64/arm64
```

The native smoke uses the developer plugin tier. It does not replace the pre-release gate: install the packed tarball in
a clean Desktop host, approve the `server-write` capability prompt, and answer and cancel one real task interactively.

The package contains the built server, `dist/gui/plugin.toml`, CommonJS and locale files, the auth and relay helpers,
[release notes](CHANGELOG.md), screenshots, and bundled third-party notices.

## Upstream drift checks

[MCP upstream drift](.github/workflows/drift.yml) runs daily at **05:17 UTC** on GitHub Actions and accepts a manual
**Run workflow**. Each check reports independently:

| Local command            | What triggers review                                                                                                                                                                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run drift:spec`     | A new or promoted Beta/Stable extension in the [official MCP catalog](https://modelcontextprotocol.io/extensions/overview), a changed method or published extension specification, or a new or revised dated core protocol. Draft and Experimental publications are excluded.                                                               |
| `bun run drift:opencode` | Changes to the latest stable V2 tag **or** the development branch: MCP-related experimental flags, negotiation and transport code, extension identifiers, wire methods and SDK dependencies, plus the Desktop plugin contract, Psychoscript host/runtime, and Desktop toolchain. Source changes are leads for review, not proof of support. |
| `bun run drift:probe`    | A plugin-free copy of the newest V2 release behaves differently. It checks extension negotiation, Skills registration, App resource reads and card requests with default and experimental flags. It also checks whether native OAuth performs a headless client-credentials grant.                                                          |

The source checks resolve live Git refs on every run. They exit `0` for no relevant changes, `1` for drift (with changed
items and upstream comparison links), and `2` if the check could not complete. They cache Git objects locally;
`DRIFT_CACHE_DIR` overrides the cache directory. The runtime probe installs the exact tagged CLI temporarily through
npm, or accepts `TEST_OPENCODE` pointing at that release.

For `drift:spec` and `drift:opencode`, the scheduled workflow distinguishes aligned (`0`), drift (`1`), and error (`2`).
On drift it writes only `drift/spec.json` or `drift/opencode.json`, reruns the check, and publishes only when the rerun
is aligned and that reference file has a diff. Setup and parse errors still fail. The fixed branches `drift/mcp-spec`
and `drift/opencode-source` each have at most one open review PR, and nothing auto-merges. Automation never ports
production code. A dedicated maintenance workflow runs on every push to `main`, on schedule, and on manual dispatch.
Like Renovate, it leaves a branch behind `main` alone unless it no longer rebases cleanly. It only tries the rebase and
never pushes it; a conflict launches a separate same-branch coding task whose prompt is limited to resolving that
rebase, running format/typecheck/tests, and pushing without merge. The daily publisher run fast-forwards or rebases its
branch onto `origin/main`, preserving human/Copilot commits, and adds at most one new drift automation commit, verified
to contain exactly the reference file. Rebased branches use a guarded `--force-with-lease=refs/heads/<branch>:<old-sha>`
push; all other updates use a regular fast-forward push. The full branch diff still drives classification, so preserved
non-reference work is labeled **Implementation/non-reference changes: Yes**. Only an original reference-only PR is
automatically closed and its branch deleted when main is already aligned with current upstream. Any implementation,
test, tooling, or other file keeps the PR open for review.

After PR creation or a reference update, PAT-authored branch activity from `COPILOT_BOT_TOKEN` relies on its normal CI
events and skips duplicate manual dispatch. With only `GITHUB_TOKEN`, the workflow makes one best-effort
`gh workflow run ci.yml --ref <branch>` dispatch using `actions: write`; failure emits a visible warning because GitHub
can suppress bot-authored events. Later reviewer pushes trigger normal PR workflows. The initial body is already
classified.

### Drift automation

You are asked for a review when a drift PR is ready to merge, or when the agents cannot resolve it. Nothing merges by
itself.

1. A drift PR is a draft until an audit passes. [Drift agent](.github/workflows/drift-agent.yml) starts an audit for
   every new head, so it also covers rebases, manual pushes and audit runs that died.
2. The [audit](.github/workflows/drift-audit.md) runs the checks itself, gives the agent the full upstream source and no
   write access, and reports in one comment plus the `drift-audit` commit status.
3. A clean audit marks the PR ready and requests your review. With blockers, a
   [fix agent](.github/workflows/drift-fix.md) commits to the same branch, limited to `src/`, `test/`, `docs/` and
   `README.md`, and the result is audited again. After two rounds, or when the fix agent changes nothing, you are asked.

Both agents are [GitHub Agentic Workflows](https://github.github.com/gh-aw/) running GPT-5.6 Luna with high reasoning,
GitHub's economy tier: a fraction of Sonnet's cost, at some risk to judgement quality. Recompile with `gh aw compile`.
They need two secrets: `COPILOT_GITHUB_TOKEN`, a fine-grained token with only the **Copilot Requests** permission, and
`COPILOT_BOT_TOKEN`, which pushes fixes and marks PRs ready. Running the audit by hand with `replay` checks a past
`<base>..<head>` range without publishing.

Set the repository variable `DRIFT_AGENT` to `copilot` to go back to Copilot cloud agent audits, described below.
Copilot resolves rebase conflicts in both modes.

### Copilot cloud agent mode

The PR description answers why Copilot does or does not recommend merging, one reason per upstream change. Copilot
checks its note with `check-findings` before committing.

While Copilot is working on a drift branch, publication and maintenance leave it alone until their next run.

An audit that finishes without committing findings is requested again by the next drift or maintenance run.

Like Renovate, automation rebuilds an outdated branch instead of rebasing it: if the branch changes only the drift
reference and `main`'s reference has moved since, it becomes `main` plus the current reference, in the same PR, followed
by a new audit. A branch with any other change is kept, and Copilot resolves conflicts.

A Copilot session commits in the name of the account that started it. Once the session has finished, the result workflow
re-authors those commits as the bot account and keeps Copilot as co-author. The automation's own commits use the bot
account too. Re-authored commits lose GitHub's Verified badge.

GitHub holds workflows for approval after Copilot pushes. The result workflow then starts CI itself and rebuilds "What
this PR changes", but only when the branch itself changed nothing in `.github/`; otherwise it asks for approval. Bot
pushes run workflows without approval, so publication and maintenance never push a branch that changes `.github/`.

Until there are findings, the description warns that nothing has been reviewed yet and says where the review will
appear. Each PR description reads top-down for a reviewer: a short status, Copilot's findings, what changed upstream,
what the PR changes (from its commit messages and files), then collapsed evidence. The
[classification workflow](.github/workflows/drift-pr-classification.yml) recalculates the status line and change section
when a same-repo `drift/*` PR is opened, synchronized, reopened, or marked ready for review. **Reference-only** means no
file except the exact drift reference changed; anything else, including tests or tooling, is **Implementation
included**.

Copilot's run log does not contain its conclusions, so the task asks Copilot to commit them to an `audit` array in the
drift reference file: `Recommendation: merge` or `Recommendation: do not merge yet`, then a few plain sentences. The
automation keeps that array until the tracked upstream sources move and does not request another audit while it exists;
delete it to ask for a new one. The status recommends merging only when Copilot recorded that advice and the checks
passed. Without findings it says so instead of treating a finished job as approval.

An automatic coding-agent task using GitHub Auto model selection is requested whenever drift publication confirms a PR
without findings and the existing main Agent Tasks PAT is configured. The scheduled workflow uses
`POST /agents/repos/{owner}/{repo}/tasks` with a user-to-server PAT and static instructions to treat the current PR and
upstream compare links as untrusted data, decide whether a reference-only merge is sufficient, and, if needed, edit that
exact same branch, add or update tests, run relevant tests, and not merge. The agent records findings as described
above; it must not attempt to post a PR comment. The [result workflow](.github/workflows/copilot-drift-result.yml) uses
`GITHUB_TOKEN` to refresh the status line and keep one `github-actions[bot]`-attributed `[Automated Copilot audit]`
comment that only points to the description. Reports and comments must not expose tokens, credentials, or sensitive log
data. The payload names the repository, PR number, and exact head branch, but does not embed the PR body or report. The
schedule and manual dispatches backfill open drift PRs. A push to `main` never requests an audit; it only asks Copilot
to resolve a rebase conflict, such as one caused by a new drift baseline on `main`. A hidden `copilot-task-requested:`
head-SHA marker prevents duplicate requests and is written only after a successful task response while preserving the
rest of the body. Old assignment markers do not suppress tasks. Body-only edits and the classification workflow do not
request tasks; later automated reference updates may request a task for the new head SHA. A missing Agent token produces
an Actions notice without stopping deterministic PR automation. Unexpected configured-token Agent Tasks API failures
fail visibly. Direct Agent Tasks remain Copilot bot-authored. Only 403/422 use a clearly labeled automated-CI `@copilot`
comment fallback, authored by the preferred publication-token owner. Maintenance close comments are also prefixed with
`[Automated drift CI]`.

### One-time Copilot setup

Create the machine-user account `moritzfl-bot`, add it as a repository collaborator with **Write**, and create a classic
PAT because fine-grained PATs cannot currently access a personal-user repository merely as an outside collaborator.
Grant only `repo` and `workflow`, set a short expiration, and use it only for these repositories. No Agent Tasks
permission is needed on this publication token unless direct tasks are explicitly desired. Store it as the repository
Actions secret `COPILOT_BOT_TOKEN`; never print or commit it. The bot account's Write access and the secret's short
lifetime limit the broad classic-token scope.

Keep a separate user-to-server PAT owned by `moritzfl` as the existing main Actions secret with **Agent tasks:
read/write**. This main PAT retains direct Agent Tasks access and is used exclusively for direct `/agents` calls. It
never receives publication writes. Publication and maintenance prefer `COPILOT_BOT_TOKEN`, then `GITHUB_TOKEN`; branch
pushes, PR publication/body edits, comments, closes, and maintenance therefore appear as `moritzfl-bot` when the bot
token is configured and as `github-actions[bot]` otherwise. This avoids human-looking comments when the bot token is
absent. Direct Agent Tasks never fall back to the bot or to `GITHUB_TOKEN`; when they succeed, Copilot work appears as
the Copilot agent rather than as a human-authored `@copilot` request.

GitHub Agent Tasks is a public preview available to Copilot Pro, Pro+, and Max, subject to repository policy and model
availability. `head_ref` plus `base_ref` targets coding execution on the existing PR branch; this is distinct from the
Issues assignee API, which can request review/assignment without guaranteeing a coding-agent session or edit. A live run
is still required to verify account, repository-policy, and endpoint availability. If that endpoint returns 403 or 422,
automation posts an `@copilot` comment prefixed `[Automated drift CI fallback — GitHub Agent Tasks API unavailable]`.
GitHub attributes any comment made with a PAT to the token owner, even when the text identifies CI as the originator;
server-to-server `GITHUB_TOKEN` cannot start Agent Tasks. The 403/422 fallback uses `COPILOT_BOT_TOKEN` first and falls
back to `GITHUB_TOKEN` when the bot secret is absent, so its label is always shown and configured runs avoid
human-looking comments. The rebase-conflict fallback follows the same order. Direct `/agents` calls continue to use only
the existing main PAT. GitHub Auto still selects the model; other API failures fail visibly.

`drift:probe` remains an explicit failing/reporting runtime alert. It has no safe reference baseline: the workflow does
not invent one, edit test expectations, or open a drift PR for it. Review runtime behavior and update
[`test/opencode.test.ts`](test/opencode.test.ts) only after verifying the new behavior. For a manual source review, run
`bun run drift:spec --write-baseline` or `bun run drift:opencode --write-baseline` and inspect the diff in
[`drift/`](drift/).

## License

[Apache-2.0](LICENSE).
