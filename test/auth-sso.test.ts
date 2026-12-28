import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { Schema as S } from "effect"
import { authExtensions } from "../src/auth/transport.ts"
import { probeAuth } from "../src/auth/diagnostic.ts"
import type { KeyStore } from "../src/auth/keychain.ts"
import { cachedIdentity, forgetIdentity, interactiveIdentity, tokenCache, tokenCacheIdentity } from "../src/auth/sso.ts"
import { auth, strict, type Enterprise } from "../src/shared/config.ts"
import { body, context, discovery, distFile, http, json, mcp, stdio } from "./helpers.ts"

function jwt(claims: Record<string, unknown>) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.signature`
}

function claims(token: string) {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>
}

async function assertPromptAbort(promise: Promise<unknown>) {
  let timer!: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Sign-in did not reject promptly after abort.")), 2000)
  })
  try {
    await assert.rejects(Promise.race([promise, timeout]), (error) => {
      assert.equal((error as Error).name, "AbortError")
      return true
    })
  } finally {
    clearTimeout(timer)
  }
}

test("SSO cache identity covers auth policy but not storage preference", () => {
  const base: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "UNUSED_RESOURCE_SECRET",
    idpTokenEndpoint: "https://sso.example.com/token",
    idpClientId: "sso-client",
    idpLogin: { issuer: "https://sso.example.com", scope: "openid offline_access" },
  }
  const legacy = [
    2,
    "https://sso.example.com/",
    "https://sso.example.com/token",
    "sso-client",
    "browser",
    "openid offline_access",
    null,
  ]
  const expected = createHash("sha256").update(JSON.stringify(legacy)).digest("hex")
  assert.equal(tokenCacheIdentity(base), expected, "unchanged default configs must retain their existing cache")

  const policyValues: Record<string, unknown> = {
    redirectUri: "http://127.0.0.1/callback",
    acrValues: "urn:example:mfa",
    loginHint: "user@example.com",
    prompt: "login",
    maxAge: 300,
    forceAuthn: true,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: true,
    validateInResponseTo: "never",
    acceptedClockSkewMs: 1000,
    maxAssertionAgeMs: 1000,
    identifierFormat: "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
    acsUrl: "http://127.0.0.1/saml/acs",
    certificate: "public-certificate",
    certificateFile: "/tmp/certificate.pem",
    decryptionKeyEnv: "DECRYPTION_KEY",
    decryptionKeyFile: "/tmp/decryption-key.pem",
  }
  for (const [key, value] of Object.entries(policyValues)) {
    const config = { ...base, idpLogin: { ...base.idpLogin!, [key]: value } } as Enterprise
    assert.notEqual(tokenCacheIdentity(config), expected, `${key} must change the cache identity`)
  }
  assert.notEqual(tokenCacheIdentity({ ...base, scope: "reports:read" }), expected)
  assert.equal(
    tokenCacheIdentity({ ...base, idpLogin: { ...base.idpLogin!, cache: "keychain" } }),
    expected,
    "storage preference must not force reauthentication",
  )
  assert.equal(
    tokenCacheIdentity({ ...base, idpLogin: { ...base.idpLogin!, mode: "browser" } }),
    expected,
    "explicit defaults must retain the cache",
  )
})

test("interactive OIDC login caches the ID token and refreshes it", async (t) => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-"))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  const cacheFile = join(cacheDirectory, "identity.json")

  let idp = ""
  let nonce = ""
  let tokens = 0
  const grants: string[] = []
  const server = await http(t, async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/openid-configuration")
      return json(res, {
        issuer: idp,
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        jwks_uri: `${idp}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        scopes_supported: ["openid", "offline_access"],
      })

    if (req.method === "GET" && req.url?.startsWith("/authorize")) {
      const url = new URL(req.url, idp)
      assert.equal(url.searchParams.get("client_id"), "sso-client")
      assert.equal(url.searchParams.get("code_challenge_method"), "S256")
      assert.equal(url.searchParams.get("scope"), "openid offline_access")
      assert.equal(url.searchParams.get("acr_values"), "urn:example:mfa")
      assert.equal(url.searchParams.get("login_hint"), "user@example.com")
      assert.equal(url.searchParams.get("prompt"), "select_account")
      assert.equal(url.searchParams.get("max_age"), "300")
      nonce = url.searchParams.get("nonce")!
      assert.ok(nonce)
      const redirect = new URL(url.searchParams.get("redirect_uri")!)
      redirect.searchParams.set("code", "authorization-code")
      redirect.searchParams.set("state", url.searchParams.get("state")!)
      redirect.searchParams.set("iss", idp)
      res.writeHead(302, { location: redirect.href }).end()
      return
    }

    if (req.method === "POST" && req.url === "/token") {
      const form = new URLSearchParams(await body(req))
      const grant = form.get("grant_type")!
      grants.push(grant)
      assert.equal(form.get("client_id"), "sso-client")
      assert.equal(form.get("client_secret"), "idp-secret")
      if (grant === "authorization_code") {
        assert.equal(form.get("code"), "authorization-code")
        assert.equal(form.get("code_verifier")?.length, 43)
      } else {
        assert.equal(grant, "refresh_token")
        assert.equal(form.get("refresh_token"), "refresh-token")
      }
      tokens += 1
      return json(res, {
        access_token: `access-${tokens}`,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "refresh-token",
        id_token: jwt({
          iss: idp,
          aud: "sso-client",
          exp: Math.floor(Date.now() / 1000) + 3600,
          ...(grant === "authorization_code" ? { nonce } : {}),
        }),
      })
    }

    json(res, {}, 404)
  })
  idp = server

  const old = process.env.TEST_IDP_SECRET
  process.env.TEST_IDP_SECRET = "idp-secret"
  t.after(() => {
    if (old === undefined) delete process.env.TEST_IDP_SECRET
    else process.env.TEST_IDP_SECRET = old
  })

  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "TEST_IDP_SECRET",
    idpTokenEndpoint: `${idp}/token`,
    idpClientId: "sso-client",
    idpSecretEnv: "TEST_IDP_SECRET",
    idpLogin: {
      issuer: idp,
      scope: "openid offline_access",
      acrValues: "urn:example:mfa",
      loginHint: "user@example.com",
      prompt: "select_account",
      maxAge: 300,
    },
  }
  const identity = interactiveIdentity(config, {
    allowLogin: true,
    cacheFile,
    open: async (url) => {
      const response = await fetch(url)
      assert.equal(response.status, 200)
      assert.match(await response.text(), /Signed in/)
    },
  })

  const first = await identity()
  assert.deepEqual(claims(first), {
    iss: idp,
    aud: "sso-client",
    exp: claims(first).exp,
    nonce,
  })
  assert.deepEqual(grants, ["authorization_code"])
  assert.equal((await cachedIdentity(config, { cacheFile })).state, "valid")
  const neverOpen = async () => assert.fail("A silent connection opened the browser")
  for (const other of [
    { ...config, idpTokenEndpoint: `${idp}/other-token` },
    { ...config, idpLogin: { ...config.idpLogin!, mode: "device" as const } },
    { ...config, idpLogin: { ...config.idpLogin!, mode: "saml" as const } },
  ]) {
    assert.equal((await cachedIdentity(other, { cacheFile })).state, "missing")
    await assert.rejects(
      interactiveIdentity(other, { cacheFile, open: neverOpen, server: "company" })(),
      /\/mcp-sso-login company/,
    )
    assert.equal((await cachedIdentity(config, { cacheFile })).state, "valid")
  }

  const cached = JSON.parse(await readFile(cacheFile, "utf8")) as { tokens: { id_token: string } }
  assert.equal(cached.tokens.id_token, first)
  assert.ok(!JSON.stringify(cached).includes("idp-secret"))

  assert.equal(await identity(), first)
  assert.deepEqual(grants, ["authorization_code"])

  cached.tokens.id_token = jwt({
    ...claims(first),
    exp: Math.floor(Date.now() / 1000) - 10,
    nonce: randomBytes(8).toString("hex"),
  })
  await writeFile(cacheFile, JSON.stringify(cached))
  assert.equal((await cachedIdentity(config, { cacheFile })).state, "expired")
  const refreshed = await identity()
  assert.notEqual(refreshed, first)
  assert.deepEqual(grants, ["authorization_code", "refresh_token"])
  await writeFile(cacheFile, JSON.stringify({ ...cached, version: 1 }))
  assert.equal((await cachedIdentity(config, { cacheFile })).state, "missing")
})

test("interactive OIDC browser login aborts while waiting for the callback", async (t) => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-abort-callback-"))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  let idp = ""
  let exchanges = 0
  const server = await http(t, async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/openid-configuration")
      return json(res, {
        issuer: idp,
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        jwks_uri: `${idp}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["openid"],
      })
    if (req.method === "POST" && req.url === "/token") {
      exchanges += 1
      return json(res, { error: "invalid_grant" }, 400)
    }
    json(res, {}, 404)
  })
  idp = server
  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "UNUSED_RESOURCE_SECRET",
    idpTokenEndpoint: `${idp}/token`,
    idpClientId: "sso-client",
    idpLogin: { issuer: idp, scope: "openid", cache: "file" },
  }
  const controller = new AbortController()
  t.after(() => controller.abort())
  const opened = Promise.withResolvers<void>()
  let callbackUrl: URL | undefined
  const identity = interactiveIdentity(config, {
    allowLogin: true,
    cacheFile: join(cacheDirectory, "identity.json"),
    timeoutMs: 5000,
    signal: controller.signal,
    open: async (url) => {
      callbackUrl = new URL(url.searchParams.get("redirect_uri")!)
      opened.resolve()
    },
  })

  const login = identity()
  await opened.promise
  await delay(10)
  controller.abort()
  await assertPromptAbort(login)
  assert.ok(callbackUrl)
  await assert.rejects(fetch(callbackUrl))
  assert.equal(exchanges, 0)
})

async function seedExpiredCache(config: Enterprise, cacheFile: string) {
  await tokenCache(config).write(
    { cacheFile },
    {
      access_token: "expired-access",
      token_type: "Bearer",
      refresh_token: "expired-refresh",
      id_token: jwt({
        iss: new URL(config.idpLogin!.issuer).href,
        aud: config.idpClientId,
        exp: Math.floor(Date.now() / 1000) - 10,
      }),
    },
    { client_id: config.idpClientId! },
  )
}

async function refreshConfig(t: TestContext) {
  let idp = ""
  let nonce = ""
  const grants: string[] = []
  const server = await http(t, async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/openid-configuration")
      return json(res, {
        issuer: idp,
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        jwks_uri: `${idp}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        scopes_supported: ["openid", "offline_access"],
      })
    if (req.method === "GET" && req.url?.startsWith("/authorize")) {
      const url = new URL(req.url, idp)
      nonce = url.searchParams.get("nonce")!
      const redirect = new URL(url.searchParams.get("redirect_uri")!)
      redirect.searchParams.set("code", "fresh-authorization-code")
      redirect.searchParams.set("state", url.searchParams.get("state")!)
      redirect.searchParams.set("iss", idp)
      res.writeHead(302, { location: redirect.href }).end()
      return
    }
    if (req.method === "POST" && req.url === "/token") {
      const form = new URLSearchParams(await body(req))
      const grant = form.get("grant_type")!
      grants.push(grant)
      if (grant === "refresh_token")
        return json(res, { access_token: "refreshed-access", token_type: "Bearer", refresh_token: "fresh-refresh" })
      assert.equal(grant, "authorization_code")
      return json(res, {
        access_token: "fresh-access",
        token_type: "Bearer",
        refresh_token: "fresh-refresh",
        id_token: jwt({ iss: idp, aud: "sso-client", exp: Math.floor(Date.now() / 1000) + 3600, nonce }),
      })
    }
    json(res, {}, 404)
  })
  idp = server
  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "UNUSED_RESOURCE_SECRET",
    idpTokenEndpoint: `${idp}/token`,
    idpClientId: "sso-client",
    idpLogin: { issuer: idp, scope: "openid offline_access", cache: "file" },
  }
  return { config, grants, nonce: () => nonce }
}

test("OIDC refresh without id_token clears an expired identity when login is disabled", async (t) => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-refresh-required-"))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  const cacheFile = join(cacheDirectory, "identity.json")
  const { config, grants } = await refreshConfig(t)
  await seedExpiredCache(config, cacheFile)
  const identity = interactiveIdentity(config, {
    cacheFile,
    allowLogin: false,
    open: () => assert.fail("disabled login must not open a browser"),
  })
  await assert.rejects(identity(), /\/mcp-sso-login/)
  assert.deepEqual(grants, ["refresh_token"])
  const cached = JSON.parse(await readFile(cacheFile, "utf8")) as { tokens?: unknown }
  assert.equal(cached.tokens, undefined)
})

test("OIDC refresh without id_token falls through to explicit reauthentication", async (t) => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-refresh-login-"))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  const cacheFile = join(cacheDirectory, "identity.json")
  const { config, grants, nonce } = await refreshConfig(t)
  await seedExpiredCache(config, cacheFile)
  const identity = interactiveIdentity(config, {
    cacheFile,
    allowLogin: true,
    open: async (url) => {
      const response = await fetch(url)
      assert.equal(response.status, 200)
      assert.match(await response.text(), /Signed in/)
    },
  })
  const token = await identity()
  assert.deepEqual(grants, ["refresh_token", "authorization_code"])
  assert.equal(claims(token).nonce, nonce())
  assert.equal((await cachedIdentity(config, { cacheFile })).state, "valid")
})

test("interactive OIDC dynamically registers a client when idpClientId is omitted", async (t) => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-dcr-"))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  const cacheFile = join(cacheDirectory, "identity.json")
  let idp = ""
  let registrations = 0
  let grants = 0
  let nonce = ""
  const server = await http(t, async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/openid-configuration")
      return json(res, {
        issuer: idp,
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        registration_endpoint: `${idp}/register`,
        jwks_uri: `${idp}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["openid"],
      })
    if (req.method === "POST" && req.url === "/register") {
      const metadata = JSON.parse(await body(req)) as { redirect_uris?: string[]; application_type?: string }
      assert.equal(metadata.redirect_uris?.length, 1)
      assert.match(metadata.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
      assert.equal(metadata.application_type, "native")
      registrations += 1
      return json(res, {
        client_id: "dynamic-client",
        redirect_uris: metadata.redirect_uris,
        token_endpoint_auth_method: "none",
      })
    }
    if (req.method === "GET" && req.url?.startsWith("/authorize")) {
      const url = new URL(req.url, idp)
      assert.equal(url.searchParams.get("client_id"), "dynamic-client")
      nonce = url.searchParams.get("nonce")!
      const redirect = new URL(url.searchParams.get("redirect_uri")!)
      redirect.searchParams.set("code", "dynamic-code")
      redirect.searchParams.set("state", url.searchParams.get("state")!)
      redirect.searchParams.set("iss", idp)
      res.writeHead(302, { location: redirect.href }).end()
      return
    }
    if (req.method === "POST" && req.url === "/token") {
      const form = new URLSearchParams(await body(req))
      assert.equal(form.get("grant_type"), "authorization_code")
      assert.equal(form.get("client_id"), "dynamic-client")
      grants += 1
      return json(res, {
        access_token: "[REDACTED:env-secret:9db0cff09018]",
        token_type: "Bearer",
        id_token: jwt({
          iss: idp,
          aud: "dynamic-client",
          exp: Math.floor(Date.now() / 1000) + 3600,
          nonce,
        }),
      })
    }
    json(res, {}, 404)
  })
  idp = server

  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "UNUSED_RESOURCE_SECRET",
    idpTokenEndpoint: `${idp}/token`,
    idpLogin: { issuer: idp, scope: "openid", cache: "file" },
  }
  const identity = interactiveIdentity(config, {
    allowLogin: true,
    cacheFile,
    open: async (url) => {
      assert.equal((await fetch(url)).status, 200)
    },
  })
  const token = await identity()
  assert.ok(token)
  assert.equal(registrations, 1)
  assert.equal(grants, 1)
  assert.equal(await identity.clientId(), "dynamic-client")
  assert.equal(await identity.clientSecret(), undefined)

  const second = interactiveIdentity(config, {
    cacheFile,
    open: async () => assert.fail("cached identity should not open the browser"),
  })
  assert.equal(await second(), token)
  assert.equal(await second.clientId(), "dynamic-client")
  assert.equal(registrations, 1)
  assert.equal(grants, 1)
})

test("interactive OIDC login rejects an empty iss value before token exchange", async (t) => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-empty-iss-"))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  const cacheFile = join(cacheDirectory, "identity.json")
  let idp = ""
  let nonce = ""
  let exchanges = 0
  const server = await http(t, async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/openid-configuration")
      return json(res, {
        issuer: idp,
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        jwks_uri: `${idp}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["openid"],
      })
    if (req.method === "GET" && req.url?.startsWith("/authorize")) {
      const url = new URL(req.url, idp)
      nonce = url.searchParams.get("nonce")!
      const redirect = new URL(url.searchParams.get("redirect_uri")!)
      redirect.searchParams.set("code", "authorization-code")
      redirect.searchParams.set("state", url.searchParams.get("state")!)
      redirect.searchParams.set("iss", "")
      res.writeHead(302, { location: redirect.href }).end()
      return
    }
    if (req.method === "POST" && req.url === "/token") {
      exchanges += 1
      return json(res, {
        access_token: "access-token",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "refresh-token",
        id_token: jwt({ iss: idp, aud: "sso-client", exp: Math.floor(Date.now() / 1000) + 3600, nonce }),
      })
    }
    json(res, {}, 404)
  })
  idp = server
  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "UNUSED_RESOURCE_SECRET",
    idpTokenEndpoint: `${idp}/token`,
    idpClientId: "sso-client",
    idpLogin: { issuer: idp, scope: "openid", cache: "file" },
  }
  const identity = interactiveIdentity(config, {
    allowLogin: true,
    cacheFile,
    open: async (url) => {
      assert.equal((await fetch(url)).status, 200)
    },
  })
  await assert.rejects(identity(), /Issuer mismatch in authorization response/)
  assert.equal(exchanges, 0)
})

test("interactive OIDC cache is encrypted with a key store", async (t) => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-keychain-"))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  const cacheFile = join(cacheDirectory, "identity.json")
  let key: string | undefined
  const keyStore: KeyStore = {
    kind: "memory",
    async get() {
      return key
    },
    async set(value) {
      key = value
    },
    async remove() {
      const had = key !== undefined
      key = undefined
      return had
    },
  }

  let idp = ""
  let nonce = ""
  let grants = 0
  const server = await http(t, async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/openid-configuration")
      return json(res, {
        issuer: idp,
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        jwks_uri: `${idp}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["openid"],
      })
    if (req.method === "GET" && req.url?.startsWith("/authorize")) {
      const url = new URL(req.url, idp)
      const redirect = new URL(url.searchParams.get("redirect_uri")!)
      nonce = url.searchParams.get("nonce")!
      redirect.searchParams.set("code", "encrypted-code")
      redirect.searchParams.set("state", url.searchParams.get("state")!)
      redirect.searchParams.set("iss", idp)
      res.writeHead(302, { location: redirect.href }).end()
      return
    }
    if (req.method === "POST" && req.url === "/token") {
      const form = new URLSearchParams(await body(req))
      assert.equal(form.get("grant_type"), "authorization_code")
      grants += 1
      return json(res, {
        access_token: "[REDACTED:env-secret:e2c83d1f00bd]",
        token_type: "Bearer",
        id_token: jwt({
          iss: idp,
          aud: "sso-client",
          exp: Math.floor(Date.now() / 1000) + 3600,
          nonce,
        }),
      })
    }
    json(res, {}, 404)
  })
  idp = server

  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "UNUSED_RESOURCE_SECRET",
    idpTokenEndpoint: `${idp}/token`,
    idpClientId: "sso-client",
    idpLogin: { issuer: idp, scope: "openid", cache: "keychain" },
  }
  const identity = interactiveIdentity(config, {
    allowLogin: true,
    cacheFile,
    keyStore,
    open: async (url) => {
      assert.equal((await fetch(url)).status, 200)
    },
  })
  const token = await identity()
  assert.ok(token)
  assert.equal(grants, 1)
  assert.equal((await cachedIdentity(config, { cacheFile, keyStore })).storage, "keychain")
  assert.equal((await cachedIdentity(config, { cacheFile, keyStore })).state, "valid")
  assert.match(key ?? "", /^[\w-]{43}$/)
  const encrypted = JSON.parse(await readFile(`${cacheFile}.enc`, "utf8")) as { alg: string; data: string }
  assert.equal(encrypted.alg, "A256GCM")
  assert.ok(!JSON.stringify(encrypted).includes(token))

  assert.equal(await identity(), token)
  assert.equal(grants, 1)
  assert.equal(await forgetIdentity(config, { cacheFile, keyStore }), true)
  assert.equal((await cachedIdentity(config, { cacheFile, keyStore })).state, "missing")
  assert.equal(key, undefined)
})

test("plaintext SSO cache migrates to an encrypted cache", async (t) => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-migrate-"))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  const cacheFile = join(cacheDirectory, "identity.json")
  let key: string | undefined
  const keyStore: KeyStore = {
    kind: "memory",
    async get() {
      return key
    },
    async set(value) {
      key = value
    },
    async remove() {
      key = undefined
      return true
    },
  }
  const idp = "https://sso.example.com"
  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "UNUSED_RESOURCE_SECRET",
    idpTokenEndpoint: `${idp}/token`,
    idpClientId: "sso-client",
    idpLogin: { issuer: idp, cache: "keychain" },
  }
  await tokenCache(config).write(
    { cacheFile },
    {
      access_token: "[REDACTED:env-secret:3dfe5370e427]",
      token_type: "Bearer",
      id_token: jwt({
        iss: idp,
        aud: "sso-client",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    },
  )
  const identities = await Promise.all(Array.from({ length: 5 }, () => cachedIdentity(config, { cacheFile, keyStore })))
  for (const identity of identities) {
    assert.equal(identity.state, "valid")
    assert.equal(identity.storage, "keychain")
  }
  assert.ok(await readFile(`${cacheFile}.enc`, "utf8"))
  await assert.rejects(readFile(cacheFile, "utf8"), /ENOENT/)
  assert.ok(key)
})

test("auto cache falls back if the keychain opens an entry but cannot read it", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-unavailable-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const cacheFile = join(directory, "identity.json")
  const keyStore: KeyStore = {
    kind: "memory",
    async get() {
      throw new Error("Keychain is locked")
    },
    async set() {
      assert.fail("Keychain is locked")
    },
    async remove() {
      return false
    },
  }
  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "UNUSED_RESOURCE_SECRET",
    idpTokenEndpoint: "https://idp.example.com/token",
    idpClientId: "sso-client",
    idpLogin: { issuer: "https://idp.example.com" },
  }
  const cache = tokenCache(config)
  const options = { cacheFile, keyStore }
  assert.equal(await cache.exclusive(options, () => cache.write(options, undefined)), "file")
  assert.equal((await cachedIdentity(config, options)).storage, "file")
  const required = tokenCache({ ...config, idpLogin: { ...config.idpLogin!, cache: "keychain" } })
  await assert.rejects(
    required.exclusive(options, () => required.readAndMigrate(options)),
    /OS keychain/,
  )
})

test("enterprise auth accepts exactly one identity source", () => {
  const decode = S.decodeUnknownSync(auth, strict)
  const base = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "RESOURCE_SECRET",
    idpTokenEndpoint: "https://idp.example.com/token",
    idpClientId: "sso-client",
    idpLogin: { issuer: "https://idp.example.com" },
  }
  assert.equal(decode(base).type, "enterprise-auth")
  assert.throws(() => decode({ ...base, idTokenEnv: "ID_TOKEN" }), /exactly one of/)
  assert.throws(
    () => decode({ ...base, idpLogin: { issuer: "https://idp.example.com", redirectUri: "https://example.com/cb" } }),
    /loopback/,
  )
})

test("interactive OIDC device flow polls the token endpoint", async (t) => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-device-"))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  let idp = ""
  let polls = 0
  let opened = ""
  let challenge: string | null = null
  const server = await http(t, async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/openid-configuration")
      return json(res, {
        issuer: idp,
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        device_authorization_endpoint: `${idp}/device`,
        jwks_uri: `${idp}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["openid", "offline_access"],
      })
    if (req.method === "POST" && req.url === "/device") {
      const form = new URLSearchParams(await body(req))
      assert.equal(form.get("client_id"), "sso-client")
      assert.equal(form.get("scope"), "openid offline_access")
      assert.equal(form.get("code_challenge_method"), "S256")
      challenge = form.get("code_challenge")
      assert.ok(challenge)
      return json(res, {
        device_code: "device-code",
        user_code: "ABCD-EFGH",
        verification_uri: `${idp}/verify`,
        verification_uri_complete: `${idp}/verify?code=ABCD-EFGH`,
        expires_in: 30,
        interval: 1,
      })
    }
    if (req.method === "POST" && req.url === "/token") {
      const form = new URLSearchParams(await body(req))
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code")
      assert.equal(form.get("device_code"), "device-code")
      assert.equal(form.get("client_id"), "sso-client")
      assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), challenge)
      polls += 1
      if (polls === 1) return json(res, { error: "authorization_pending" }, 400)
      return json(res, {
        access_token: "device-access",
        token_type: "Bearer",
        id_token: jwt({
          iss: idp,
          aud: "sso-client",
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
      })
    }
    json(res, {}, 404)
  })
  idp = server

  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "UNUSED_RESOURCE_SECRET",
    idpTokenEndpoint: `${idp}/token`,
    idpClientId: "sso-client",
    idpLogin: { issuer: idp, scope: "openid offline_access", mode: "device" },
  }
  const identity = interactiveIdentity(config, {
    allowLogin: true,
    cacheFile: join(cacheDirectory, "identity.json"),
    timeoutMs: 5000,
    open: async (url) => {
      opened = url.href
    },
  })
  assert.ok(await identity())
  assert.equal(opened, `${idp}/verify?code=ABCD-EFGH`)
  assert.equal(polls, 2)
})

test("interactive OIDC device discovery ignores a device endpoint from another issuer", async (t) => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-device-issuer-"))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  let idp = ""
  let deviceCalls = 0
  let otherDeviceCalls = 0
  let opened = ""
  const server = await http(t, async (req, res) => {
    const issuer = `${idp}/tenant`
    if (req.method === "GET" && req.url === "/.well-known/oauth-authorization-server/tenant")
      return json(res, {
        issuer,
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        jwks_uri: `${idp}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["openid", "offline_access"],
      })
    if (req.method === "GET" && req.url === "/.well-known/openid-configuration/tenant")
      return json(res, {
        issuer: "https://other-issuer.example.com",
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        device_authorization_endpoint: `${idp}/device-other`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        scopes_supported: ["openid", "offline_access"],
      })
    if (req.method === "GET" && req.url === "/tenant/.well-known/openid-configuration")
      return json(res, {
        issuer,
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        device_authorization_endpoint: `${idp}/device`,
        jwks_uri: `${idp}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["openid", "offline_access"],
      })
    if (req.method === "POST" && req.url === "/device-other") {
      otherDeviceCalls += 1
      return json(res, {
        device_code: "device-code",
        user_code: "WXYZ-9876",
        verification_uri: `${idp}/verify-other`,
        expires_in: 30,
        interval: 1,
      })
    }
    if (req.method === "POST" && req.url === "/device") {
      deviceCalls += 1
      return json(res, {
        device_code: "device-code",
        user_code: "ABCD-EFGH",
        verification_uri: `${idp}/verify`,
        expires_in: 30,
        interval: 1,
      })
    }
    if (req.method === "POST" && req.url === "/token") {
      const form = new URLSearchParams(await body(req))
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code")
      assert.equal(form.get("device_code"), "device-code")
      return json(res, {
        access_token: "device-access",
        token_type: "Bearer",
        id_token: jwt({
          iss: issuer,
          aud: "sso-client",
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
      })
    }
    json(res, {}, 404)
  })
  idp = server
  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "UNUSED_RESOURCE_SECRET",
    idpTokenEndpoint: `${idp}/token`,
    idpClientId: "sso-client",
    idpLogin: { issuer: `${idp}/tenant`, scope: "openid offline_access", mode: "device" },
  }
  const identity = interactiveIdentity(config, {
    allowLogin: true,
    cacheFile: join(cacheDirectory, "identity.json"),
    timeoutMs: 5000,
    open: async (url) => {
      opened = url.href
    },
  })
  assert.ok(await identity())
  assert.equal(deviceCalls, 1)
  assert.equal(otherDeviceCalls, 0)
  assert.equal(opened, `${idp}/verify`)
})

test("interactive OIDC device login aborts during a long polling interval", async (t) => {
  const cacheDirectory = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-abort-device-"))
  t.after(() => rm(cacheDirectory, { recursive: true, force: true }))
  let idp = ""
  let polls = 0
  const server = await http(t, async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/openid-configuration")
      return json(res, {
        issuer: idp,
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        device_authorization_endpoint: `${idp}/device`,
        jwks_uri: `${idp}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["openid"],
      })
    if (req.method === "POST" && req.url === "/device")
      return json(res, {
        device_code: "device-code",
        user_code: "ABCD-EFGH",
        verification_uri: `${idp}/verify`,
        expires_in: 120,
        interval: 60,
      })
    if (req.method === "POST" && req.url === "/token") {
      polls += 1
      return json(res, { error: "authorization_pending" }, 400)
    }
    json(res, {}, 404)
  })
  idp = server
  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: "https://resource.example.com",
    clientId: "resource-client",
    secretEnv: "UNUSED_RESOURCE_SECRET",
    idpTokenEndpoint: `${idp}/token`,
    idpClientId: "sso-client",
    idpLogin: { issuer: idp, scope: "openid", mode: "device", cache: "file" },
  }
  const controller = new AbortController()
  t.after(() => controller.abort())
  const opened = Promise.withResolvers<void>()
  const identity = interactiveIdentity(config, {
    allowLogin: true,
    cacheFile: join(cacheDirectory, "identity.json"),
    timeoutMs: 5000,
    signal: controller.signal,
    open: async () => opened.resolve(),
  })

  const login = identity()
  await opened.promise
  await delay(10)
  controller.abort()
  await assertPromptAbort(login)
  await delay(25)
  assert.equal(polls, 0)
})

test("auth proxy uses a cached interactive SSO identity", async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-proxy-"))
  const previousCache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cacheHome
  t.after(async () => {
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = previousCache
    await rm(cacheHome, { recursive: true, force: true })
  })

  let idp = ""
  let auth = ""
  let resource = ""
  let access = ""
  let nonce = ""
  const jag = randomBytes(24).toString("base64url")
  const idpServer = await http(t, async (req, res) => {
    if (req.method === "GET" && req.url === "/.well-known/openid-configuration")
      return json(res, {
        issuer: idp,
        authorization_endpoint: `${idp}/authorize`,
        token_endpoint: `${idp}/token`,
        jwks_uri: `${idp}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        scopes_supported: ["openid", "offline_access"],
      })
    if (req.method === "GET" && req.url?.startsWith("/authorize")) {
      const url = new URL(req.url, idp)
      nonce = url.searchParams.get("nonce")!
      const redirect = new URL(url.searchParams.get("redirect_uri")!)
      redirect.searchParams.set("code", "authorization-code")
      redirect.searchParams.set("state", url.searchParams.get("state")!)
      redirect.searchParams.set("iss", idp)
      res.writeHead(302, { location: redirect.href }).end()
      return
    }
    if (req.method === "POST" && req.url === "/token") {
      const form = new URLSearchParams(await body(req))
      if (form.get("grant_type") === "authorization_code")
        return json(res, {
          access_token: "sso-access",
          token_type: "Bearer",
          refresh_token: "sso-refresh",
          id_token: jwt({
            iss: idp,
            aud: "sso-client",
            exp: Math.floor(Date.now() / 1000) + 3600,
            nonce,
          }),
        })
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:token-exchange")
      assert.equal(form.get("subject_token_type"), "urn:ietf:params:oauth:token-type:id_token")
      assert.equal(form.get("audience"), auth)
      assert.equal(form.get("resource"), `${resource}/mcp`)
      return json(res, {
        access_token: jag,
        token_type: "N_A",
        issued_token_type: "urn:ietf:params:oauth:token-type:id-jag",
      })
    }
    json(res, {}, 404)
  })
  idp = idpServer

  const authServer = await http(t, async (req, res) => {
    if (req.method === "GET")
      return json(res, {
        issuer: auth,
        token_endpoint: `${auth}/token`,
        authorization_endpoint: `${auth}/authorize`,
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
      })
    const form = new URLSearchParams(await body(req))
    assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer")
    assert.equal(form.get("assertion"), jag)
    access = `resource-access-${randomBytes(6).toString("hex")}`
    json(res, { access_token: access, expires_in: 120, token_type: "Bearer" })
  })
  auth = authServer

  const resourceServer = await http(t, async (req, res) => {
    if (req.url?.startsWith("/.well-known"))
      return json(res, { resource: `${resource}/mcp`, authorization_servers: [auth] })
    if (req.headers.authorization !== `Bearer ${access}`)
      return json(res, {}, 401, {
        "www-authenticate": `Bearer resource_metadata="${resource}/.well-known/oauth-protected-resource"`,
      })
    return mcp(req, res, (method) => {
      if (method === "server/discover") return discovery({ [authExtensions["enterprise-auth"]]: {} })
      if (method === "tools/list") return { tools: [{ name: "hello", inputSchema: { type: "object" } }] }
      if (method === "tools/call") return { content: [{ type: "text", text: "hello" }] }
    })
  })
  resource = resourceServer

  const old = ["TEST_SSO_CLIENT_SECRET", "TEST_SSO_RESOURCE_SECRET"].map((key) => process.env[key])
  process.env.TEST_SSO_CLIENT_SECRET = randomBytes(24).toString("base64")
  process.env.TEST_SSO_RESOURCE_SECRET = randomBytes(24).toString("base64")
  t.after(() => {
    ;["TEST_SSO_CLIENT_SECRET", "TEST_SSO_RESOURCE_SECRET"].forEach((key, index) => {
      const value = old[index]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    })
  })

  const config: Enterprise = {
    type: "enterprise-auth",
    issuer: auth,
    clientId: "resource-client",
    secretEnv: "TEST_SSO_RESOURCE_SECRET",
    idpTokenEndpoint: `${idp}/token`,
    idpClientId: "sso-client",
    idpSecretEnv: "TEST_SSO_CLIENT_SECRET",
    idpLogin: { issuer: idp, scope: "openid offline_access", cache: "file" },
  }
  const unavailable = new StdioClientTransport({
    command: process.execPath,
    args: [distFile("proxy.js")],
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
      OPENCODE_MCP_AUTH_CONFIG: JSON.stringify({ url: `${resource}/mcp`, auth: config }),
      OPENCODE_MCP_AUTH_SERVER: "company",
    },
    stderr: "pipe",
  })
  t.after(() => unavailable.close())
  await unavailable.start()
  const response = new Promise((resolve) => {
    unavailable.onmessage = resolve
  })
  await unavailable.send({ jsonrpc: "2.0", id: 1, method: "server/discover" })
  const reply = await Promise.race([response, delay(5000, undefined, { ref: false })])
  assert.match(JSON.stringify(reply) ?? "", /SSO sign-in required.*\/mcp-sso-login company/)
  await unavailable.close()
  const identity = interactiveIdentity(config, {
    allowLogin: true,
    open: async (url) => {
      const response = await fetch(url)
      assert.equal(response.status, 200)
    },
  })
  assert.ok(await identity())
  const checks = await probeAuth(
    "mcp-enterprise-auth",
    "company",
    { url: `${resource}/mcp`, auth: config },
    true,
    new AbortController().signal,
  )
  assert.deepEqual(
    checks.map(({ stage, status }) => ({ stage, status })),
    [
      { stage: "credential", status: "ok" },
      { stage: "credential", status: "ok" },
      { stage: "identity", status: "ok" },
      { stage: "mcp", status: "ok" },
    ],
  )

  const client = await stdio(t, distFile("proxy.js"), "OPENCODE_MCP_AUTH_CONFIG", {
    url: `${resource}/mcp`,
    auth: config,
  })
  assert.deepEqual(
    (await client.listTools()).tools.map(({ name }) => name),
    ["hello"],
  )
  assert.deepEqual((await client.callTool({ name: "hello", arguments: {} })).content, [{ type: "text", text: "hello" }])
})

test("enterprise SSO logout reports an empty cache", async (t) => {
  const cacheHome = await mkdtemp(join(tmpdir(), "opencode-mcp-sso-logout-"))
  const previous = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cacheHome
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = previous
    await rm(cacheHome, { recursive: true, force: true })
  })
  const ctx = context({
    "enterprise-auth": {
      servers: {
        company: {
          url: "https://tools.example.com/mcp",
          auth: {
            type: "enterprise-auth",
            issuer: "https://auth.example.com",
            clientId: "resource-client",
            secretEnv: "RESOURCE_SECRET",
            idpTokenEndpoint: "https://sso.example.com/token",
            idpClientId: "sso-client",
            idpLogin: { issuer: "https://sso.example.com", cache: "file" },
          },
        },
      },
    },
  })
  t.after(await ctx.load())
  await ctx.command("mcp-sso-logout", "company")
  assert.match(ctx.messages.at(-1)?.text ?? "", /No cached SSO identity for company/)
})

test("SSO commands select interactive Tasks and Events by qualified name", async (t) => {
  const remote = {
    url: "https://tools.example.test/mcp",
    auth: {
      type: "enterprise-auth",
      issuer: "https://auth.example.test",
      clientId: "resource-client",
      secretEnv: "RESOURCE_SECRET",
      idpTokenEndpoint: "https://sso.example.test/token",
      idpClientId: "scoped-commands",
      idpLogin: { issuer: "https://sso.example.test", cache: "file" },
    },
  }
  const ctx = context({
    tasks: { servers: { company: remote } },
    events: { servers: { company: { upstream: remote } } },
  })
  t.after(await ctx.load())
  await assert.rejects(ctx.command("mcp-sso-logout", "company"), /Choose one of: tasks\/company, events\/company/)
  for (const name of ["tasks/company", "events/company"]) {
    await ctx.command("mcp-sso-logout", name)
    assert.ok(ctx.messages.at(-1)?.text.includes(name))
  }
})
