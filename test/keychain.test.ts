import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { keychainStore } from "../src/auth/keychain.ts"

test("the OS keychain stores and removes a secret", { skip: !process.env.TEST_KEYCHAIN }, async () => {
  const store = keychainStore(`probe-${randomUUID()}`)
  assert.ok(store, "OS keychain is unavailable")
  try {
    await store.set("keychain-probe")
    assert.equal(await store.get(), "keychain-probe")
    assert.equal(await store.remove(), true)
    assert.equal(await store.get(), undefined)
  } finally {
    await store.remove().catch(() => {})
  }
})
