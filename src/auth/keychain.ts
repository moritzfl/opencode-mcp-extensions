import { createRequire } from "node:module"

export interface KeyStore {
  readonly kind: "keychain" | "memory"
  get(): Promise<string | undefined>
  set(value: string): Promise<void>
  remove(): Promise<boolean>
}

const service = "opencode-mcp-extensions"

function keyringEntry(account: string) {
  const require = createRequire(import.meta.url)
  const keyring = require("@napi-rs/keyring") as typeof import("@napi-rs/keyring")
  // keyutils is in-memory and disappears on reboot. Never silently use it for
  // persisted credentials; Windows and macOS have no equivalent option.
  return new keyring.Entry(
    service,
    account,
    process.platform === "linux" ? { linux: { store: "secret-service" } } : undefined,
  )
}

/** Returns undefined when the native binding or a persistent Linux store is unavailable. */
export function keychainStore(account: string): KeyStore | undefined {
  try {
    const entry = keyringEntry(account)
    return {
      kind: "keychain",
      async get() {
        return entry.getPassword() ?? undefined
      },
      async set(value) {
        entry.setPassword(value)
      },
      async remove() {
        return entry.deletePassword()
      },
    }
  } catch {
    return undefined
  }
}

/** Synchronous lookup used when an environment secret is absent. */
export function keychainPassword(account: string): string | undefined {
  try {
    return keyringEntry(account).getPassword() ?? undefined
  } catch {
    return undefined
  }
}
