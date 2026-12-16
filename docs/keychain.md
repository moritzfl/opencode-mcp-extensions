# OS keychain and KeePass research

Reviewed 2026-12-06 for the enterprise SSO token cache.

## Chosen library

[`@napi-rs/keyring`](https://github.com/Brooooooklyn/keyring-node) is MIT-licensed and built on
[`keyring-rs`](https://github.com/hwchen/keyring-rs) through N-API.

Why it wins:

- One API for macOS Keychain, Windows Credential Manager and Linux Secret Service.
- Prebuilt N-API binaries for macOS x64/arm64, Windows x64/ia32/arm64, Linux gnu/musl x64/arm64/arm/riscv64 and FreeBSD.
- Active releases in 2026 and very high npm usage.
- On Linux it can be pinned to Secret Service. The default fallback to kernel keyutils is deliberately not used because
  keyutils is in-memory and does not survive a reboot.
- It stores a bounded string per entry, so it does not require native compilation on the OpenCode service.

Alternatives considered:

| Package                                                    | Result                                                                                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `keytar` 7.9.0                                             | Archived by Atom, no maintenance, native build/libsecret problems. Not used even though download volume is still high. |
| Electron `safeStorage`                                     | Requires Electron; the MCP helper is a plain Node process.                                                             |
| `node-keychain`, macOS-only packages                       | Not cross-platform.                                                                                                    |
| Direct platform CLIs (`security`, `cmdkey`, `secret-tool`) | More moving parts and inconsistent output; no advantage over the maintained binding.                                   |

## Cache design

Windows Credential Manager limits a credential blob to 2560 bytes. `keyring-rs` stores strings through the Windows API
as UTF-16, which leaves roughly 1280 characters. A full OIDC cache with ID, access and refresh tokens can exceed that,
so storing the whole JSON record in one keychain entry is not portable.

The cache therefore stores a **256-bit random cache key** in the OS keychain and encrypts the token document in the
existing user cache directory with AES-256-GCM. The keychain entry is a 43-character base64url value and fits every
supported platform. The encrypted file is still subject to owner-only permissions.

- The cache file and keychain entry use the same hash of the IdP issuer, token endpoint, client, flow and scope. SAML
  also binds the entry to the IdP/SP settings. AAD binds the ciphertext to that cache ID.
- A plaintext `sso-*.json` file with the same current cache ID migrates to `sso-*.json.enc`. Older entries keyed only by
  issuer and client are left untouched and require signing in again.
- `idpLogin.cache: "auto"` uses the keychain when available and falls back to the legacy file. `"keychain"` requires it,
  and `"file"` keeps the legacy behavior.
- Linux `auto` falls back to the file when Secret Service is unavailable. `keychain` returns a clear error instead of
  silently using the non-persistent keyutils store.
- Logout removes the encrypted file and the keychain entry.

## Static credentials

Environment variables remain the first source for client secrets, private keys, IdP secrets and `headersFromEnv`. If a
referenced variable is absent, the plugin synchronously reads the OS keychain entry `opencode-mcp-extensions` /
`secret:<VARIABLE_NAME>`. Environment values take precedence.

## KeePass

KeePassXC on Linux can act as a Secret Service provider over DBus. When it is configured with a Secret Service group,
the keychain key is stored in KeePassXC without any KeePass-specific integration code. This is the recommended KeePass
path on Linux.

Native KDBX file access was evaluated and rejected for this change:

- `kdbxweb` 2.1.1 is MIT but its latest upstream push is December 2024 and its own release is from 2021. It needs an
  external Argon2 implementation for KDBX4 (for example `hash-wasm`).
- `kdbxweb` pins `@xmldom/xmldom` 0.7.x, which has multiple high-severity XML injection and denial-of-service
  advisories. Newer xmldom versions need a compatibility shim; adopting that would make this package responsible for an
  unmaintained XML parser.
- `keepassxc-cli` cannot accept a master password non-interactively. It works only for key-file-only or empty-password
  databases, so it cannot back automatic token refresh.
- Smaller KDBX packages such as `kdbx-wasm` are not established enough for credential storage.

A native KDBX mode should wait for a maintained, audited KDBX library. A dedicated KDBX file owned by this plugin would
avoid writing the user's main database, but it still needs that library and a conflict policy.

## Verification

- Unit tests cover encrypted read/write, plaintext migration, and logout.
- A native keychain probe was run on macOS: set, get, delete, and missing-entry behavior.
- CI runs the Node floor and the packaged tarball. Dedicated macOS, Windows and Linux Secret Service jobs exercise the
  real keychain before a release that advertises `keychain` as the default.
