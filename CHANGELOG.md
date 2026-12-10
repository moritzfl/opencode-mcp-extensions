# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Sign in to Enterprise-Managed Authorization with a browser-based OpenID Connect login. ID and refresh tokens are
  cached with owner-only permissions and refreshed silently; `idTokenFile` and `idTokenEnv` still work.
- Check extension load state, credential sources, SSO cache status and live MCP connections with `mcp_extensions_status`
  or `/mcp-status [probe]`.
- Start enterprise SSO explicitly with `/mcp-sso-login` and remove the cached identity with `/mcp-sso-logout`. Automatic
  connections refresh silently; credentials are scoped to the IdP token endpoint, client and login flow.
- Pass `acrValues`, `loginHint`, `prompt` and `maxAge` to the enterprise OIDC authorization request.
- Support the OIDC device authorization flow with PKCE for headless and SSH hosts with `idpLogin.mode: "device"`.
- Protect the enterprise SSO cache with a key in the OS keychain and AES-256-GCM encryption. `idpLogin.cache` can
  require the keychain or keep the legacy file; Linux prefers Secret Service and KeePassXC can supply it.
- Reopen recent App views from the **MCP Apps** side panel even when the assistant omits the `mcp-app` fence.
- Show running tasks in the **MCP Tasks** side panel with question focus and cooperative cancellation state.
- Report upstream event types and delivery modes from `/mcp-status probe`, including webhook verification and the last
  delivered event.
- Fall back to the OS keychain for absent `secretEnv`, `privateKeyEnv`, `idpSecretEnv` and `headersFromEnv` values.
- Register the enterprise IdP client dynamically when `idpClientId` is omitted, or use an HTTPS Client ID Metadata
  Document URL where the IdP supports it.
- Sign in to a SAML-only IdP with a browser POST flow. Validate signed assertions addressed to the local callback,
  including encrypted ones, then exchange the assertion for a refresh token and an ID-JAG.

### Fixed

- Remember acknowledged task replies across restarts so stale server snapshots do not reopen answered questions.
- Check negotiated Apps and Tasks support and list their available tools when probing MCP server status.
- Restore inline MCP Apps when returning to a session tab in OpenCode Desktop.
- A broken extension configuration no longer prevents the other extensions from loading.
- The first interactive SSO sign-in creates the token cache directory before taking its lock.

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

[Unreleased]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/moritzfl/opencode-mcp-extensions/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/moritzfl/opencode-mcp-extensions/commits/v0.1.0
