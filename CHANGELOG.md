# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Retry the first MCP Tasks form lookup silently if the shared service is still creating the session.

## [0.5.4] - 2026-12-31

### Fixed

- Retry temporary version-check failures instead of treating the server as a legacy endpoint, and forward upstream error
  messages, JSON-RPC codes, and HTTP statuses through the auth proxy.
- Deliver valid replies from local stdio servers after stray output and fail malformed replies immediately instead of
  waiting for a timeout.
- Let a configured server named `browse` replace the automatic browse entry, and skip malformed tool and event entries
  in proxy schema caching while forwarding lists unchanged.

## [0.5.3] - 2026-12-30

### Fixed

- MCP Extensions now starts in Desktop when loaded from a remote OpenCode server. Switching between servers with the
  same session ID and workspace path updates the Tasks panel and forms.
- The Events relay applies the replay age limit only when resuming from a saved cursor, so long waits between polls no
  longer cause it to skip events.

## [0.5.2] - 2026-12-28

### Fixed

- Stop polling completed MCP Tasks that return an empty receipt. Report invalid tool results once and keep private
  metadata out of the session.
- Show initial task progress in Desktop, retain the last message until the task changes phase, and remember the server's
  latest polling interval across restarts.
- Send an empty content object when answering approval-only task questions.
- Accept empty event titles in the Events relay, follow empty pagination cursors in the Events and tool catalogs, and
  keep polling when a page only advances the cursor. Invalid event payloads are skipped instead of ending the stream,
  and upstream JSON-RPC error data is forwarded through the relay.
- Reject device authorization endpoints served by a discovery document for another issuer, register the SSO client as a
  native application, and forward an empty `iss` value from the sign-in callback.

## [0.5.1] - 2026-12-18

### Fixed

- Show one MCP Tasks launcher in Desktop's panel menu by removing the redundant legacy menu contribution.

## [0.5.0] - 2026-12-17

### Changed

- Replace the legacy Solid Desktop bundle with a native Psychoscript plugin for OpenCode 2.6.3 and newer. The package
  now exports `dist/gui/plugin.toml` (contract 1.21) and CommonJS under `dist/gui`; the Tasks panel keeps task listing,
  question focus, native answers, and cooperative cancellation while adding server/workspace routing, stale-form
  ownership checks, offline handling, and bounded retries.

### Fixed

- Preserve MCP tool error results instead of reporting success, and prevent duplicate terminal Task notifications after
  storage failures or restarts.
- Cancel interactive auth waits on abort, clean up lost webhook subscriptions, prevent duplicate termination and
  replayed deliveries, and make fatal setup cleanup and subsequent retries reliable.
- Restore Server Card selections after failed reloads and reject unsafe header-schema references and traversal.
- Omit secret-marked Server Card input values from model-visible discovery output without changing connection setup.
- Scope SSO cache identity to the complete authentication policy and allow explicit reauthentication when a refreshed
  identity is unusable.

## [0.4.0] - 2026-12-11

### Removed

- Removed the MCP Apps tools, `mcp-app` renderer, and Apps panel. For native views, enable `experimental.mcp_apps` in
  OpenCode Desktop 2.5.0 or newer. Existing `options.apps` entries are ignored.

### Fixed

- Accept omitted replay cursors in poll and webhook delivery. The Events relay now includes the subscription ID in the
  final `events/stream` response.

## [0.3.0] - 2026-12-10

### Added

- Sign in to Enterprise-Managed Authorization with `/mcp-sso-login` using browser OIDC, OIDC device authorization for
  headless hosts, or direct SAML with signed and optionally encrypted assertions. Use `/mcp-sso-logout` to clear the
  cached identity. Automatic connections reuse or silently refresh credentials scoped to the IdP, client, flow and
  sign-in scope.
- Configure OIDC sign-in policy with `acrValues`, `loginHint`, `prompt` and `maxAge`. Register the IdP client
  dynamically or use an HTTPS Client ID Metadata Document URL where supported.
- Protect the SSO cache with AES-256-GCM encryption and an OS keychain key. `idpLogin.cache` controls whether the
  keychain is required. Environment-backed credentials can also fall back to the OS keychain.
- Check extension load state, credentials, Server Card discovery, and live MCP support with `mcp_extensions_status` or
  `/mcp-status [probe]`. Live probes report Apps and Tasks capabilities and tools, plus event types, delivery modes,
  webhook verification, and the last delivered event.
- Reopen recent App views from the **MCP Apps** side panel even when the assistant omits the `mcp-app` fence.
- Show running tasks in the **MCP Tasks** side panel with question focus and cooperative cancellation state.

### Fixed

- Remember acknowledged task replies across restarts so stale server snapshots do not reopen answered questions.
- Restore inline MCP Apps when returning to a session tab in OpenCode Desktop.
- Preserve upstream display titles and include all pages of upstream event types in the Events relay.
- A broken extension configuration no longer prevents the other extensions from loading.

## [0.2.1] - 2026-12-04

### Fixed

- Remove the extra scrollbar around embedded MCP Apps in OpenCode Desktop.

## [0.2.0] - 2026-12-03

### Changed

- Install and update all six extensions through one `opencode-mcp-extensions` package entry in OpenCode. Configure or
  disable each extension in its own options block. This replaces the standalone plugin directories.

## [0.1.0] - 2026-12-03

### Added

- Discover and connect remote MCP servers from Server Cards and AI Catalogs.
- Connect MCP servers with OAuth Client Credentials or Enterprise-Managed Authorization.
- Run durable MCP Tasks and answer short choices in Desktop's Question panel or with numbered replies in the TUI and ACP
  clients.
- Render interactive MCP Apps inside Desktop conversations.
- Use poll-only and webhook-only MCP Events in OpenCode's native event automations.

[Unreleased]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.5.4...HEAD
[0.5.4]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/moritzfl/opencode-mcp-extensions/commits/v0.1.0
