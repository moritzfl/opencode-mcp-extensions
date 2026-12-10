import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { keychainStore } from "../src/auth/keychain.ts"
import { probeAuth } from "../src/auth/diagnostic.ts"
import { env } from "../src/shared/config.ts"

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

test("an absent environment secret falls back to the OS keychain", { skip: !process.env.TEST_KEYCHAIN }, async () => {
  const name = `KEYCHAIN_ENV_PROBE_${randomUUID().replaceAll("-", "_")}`
  const store = keychainStore(`secret:${name}`)
  assert.ok(store, "OS keychain is unavailable")
  try {
    await store.set("from-keychain")
    assert.equal(env(name), "from-keychain")
    const checks = await probeAuth(
      "test",
      "fixture",
      {
        url: "https://mcp.example.test",
        headersFromEnv: { authorization: name },
      },
      false,
      AbortSignal.timeout(1000),
    )
    assert.ok(checks.some((check) => check.status === "ok" && check.message.includes("OS keychain")))
    assert.ok(!JSON.stringify(checks).includes("from-keychain"))
    process.env[name] = "from-environment"
    assert.equal(env(name), "from-environment")
  } finally {
    delete process.env[name]
    await store.remove().catch(() => {})
  }
})
