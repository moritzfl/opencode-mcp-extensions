import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { inflateRawSync } from "node:zlib"
import { Constants, IdentityProvider, ServiceProvider } from "samlify"
import { exchangeRefreshForJag, exchangeSamlAssertion, samlJwtGrant, samlLogin } from "../src/auth/saml.ts"
import { tokenCache } from "../src/auth/sso.ts"
import type { Enterprise } from "../src/shared/config.ts"
import { body, http, json } from "./helpers.ts"

function config(tokenEndpoint: string): Enterprise {
  return {
    type: "enterprise-auth",
    issuer: "https://auth.example.com",
    clientId: "resource-client",
    scope: "reports:read",
    secretEnv: "RESOURCE_SECRET",
    idpTokenEndpoint: tokenEndpoint,
    idpClientId: "saml-client",
    idpSecretEnv: "SAML_CLIENT_SECRET",
    idpLogin: {
      mode: "saml",
      issuer: "https://idp.example.com",
      entryPoint: "https://idp.example.com/sso",
      certificate: "test-certificate",
      spEntityId: "https://sp.example.com",
      cache: "file",
    },
  }
}

async function assertPromptAbort(promise: Promise<unknown>) {
  let timer!: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("SAML sign-in did not reject promptly after abort.")), 2000)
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

test("SAML assertion and refresh exchanges use the token-exchange profile", async (t) => {
  const requests: URLSearchParams[] = []
  const endpoint = await http(t, async (req, res) => {
    assert.equal(req.method, "POST")
    const form = new URLSearchParams(await body(req))
    requests.push(form)
    if (form.get("subject_token_type") === "urn:ietf:params:oauth:token-type:saml2")
      return json(res, {
        access_token: "saml-refresh",
        token_type: "N_A",
        issued_token_type: "urn:ietf:params:oauth:token-type:refresh_token",
      })
    return json(res, {
      access_token: "id-jag",
      token_type: "N_A",
      issued_token_type: "urn:ietf:params:oauth:token-type:id-jag",
    })
  })
  process.env.SAML_CLIENT_SECRET = "idp-secret"
  t.after(() => delete process.env.SAML_CLIENT_SECRET)

  const assertion = "<saml:Assertion>verified</saml:Assertion>"
  assert.equal(await exchangeSamlAssertion(config(`${endpoint}/token`), assertion), "saml-refresh")
  const saml = requests[0]!
  assert.equal(saml.get("grant_type"), "urn:ietf:params:oauth:grant-type:token-exchange")
  assert.equal(saml.get("subject_token_type"), "urn:ietf:params:oauth:token-type:saml2")
  assert.equal(saml.get("requested_token_type"), "urn:ietf:params:oauth:token-type:refresh_token")
  assert.equal(Buffer.from(saml.get("subject_token")!, "base64").toString("utf8"), assertion)
  assert.match(saml.get("scope")!, /openid/)
  assert.match(saml.get("scope")!, /reports:read/)
  assert.equal(saml.get("client_secret"), "idp-secret")

  assert.equal(
    await exchangeRefreshForJag(config(`${endpoint}/token`), "saml-refresh", {
      audience: "https://auth.example.com",
      resource: "https://tools.example.com/mcp",
      scope: "reports:read",
    }),
    "id-jag",
  )
  const jag = requests[1]!
  assert.equal(jag.get("subject_token"), "saml-refresh")
  assert.equal(jag.get("subject_token_type"), "urn:ietf:params:oauth:token-type:refresh_token")
  assert.equal(jag.get("requested_token_type"), "urn:ietf:params:oauth:token-type:id-jag")
  assert.equal(jag.get("audience"), "https://auth.example.com")
  assert.equal(jag.get("resource"), "https://tools.example.com/mcp")
})

test("SAML JAG grant reuses a cached refresh token", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "opencode-mcp-saml-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const cacheFile = join(directory, "identity.json")
  const endpoint = await http(t, async (req, res) => {
    const form = new URLSearchParams(await body(req))
    assert.equal(form.get("subject_token"), "cached-refresh")
    assert.equal(form.get("subject_token_type"), "urn:ietf:params:oauth:token-type:refresh_token")
    json(res, {
      access_token: "cached-jag",
      token_type: "N_A",
      issued_token_type: "urn:ietf:params:oauth:token-type:id-jag",
    })
  })
  process.env.SAML_CLIENT_SECRET = "idp-secret"
  t.after(() => delete process.env.SAML_CLIENT_SECRET)
  const identity = config(`${endpoint}/token`)
  const cached = {
    tokens: { access_token: "cached-refresh", token_type: "N_A", refresh_token: "cached-refresh" },
  }
  await tokenCache(identity).write({ cacheFile }, cached.tokens)
  const value = await samlJwtGrant(
    config(`${endpoint}/token`),
    { cacheFile },
    { audience: "https://auth.example.com", resource: "https://tools.example.com/mcp" },
  )
  assert.equal(value, "cached-jag")
})

test("SAML login configuration requires an entry point, SP entity and certificate", async () => {
  const { auth, strict } = await import("../src/shared/config.ts")
  const { Schema: S } = await import("effect")
  const decode = S.decodeUnknownSync(auth, strict)
  const base = config("https://idp.example.com/token")
  assert.equal(decode(base).type, "enterprise-auth")
  const { idpClientId: _, ...withoutClient } = base
  assert.throws(() => decode(withoutClient), /SAML login requires idpClientId/)
  assert.throws(() => decode({ ...base, idpLogin: { ...base.idpLogin, entryPoint: undefined } }), /entryPoint/)
  assert.throws(
    () => decode({ ...base, idpLogin: { ...base.idpLogin, certificate: undefined, certificateFile: undefined } }),
    /certificate/,
  )
  assert.throws(
    () => decode({ ...base, idpLogin: { ...base.idpLogin, acsUrl: "https://sp.example.com/acs" } }),
    /loopback SAML ACS/,
  )
})

test("SAML login aborts while waiting for the assertion", async (t) => {
  let exchanges = 0
  const endpoint = await http(t, async (req, res) => {
    exchanges += 1
    json(res, { error: "invalid_grant" }, 400)
  })
  process.env.SAML_CLIENT_SECRET = "test-secret"
  t.after(() => delete process.env.SAML_CLIENT_SECRET)
  const certificate = await readFile("test/fixtures/saml-idp-cert.pem", "utf8")
  const base = config(`${endpoint}/token`)
  const value: Enterprise = { ...base, idpLogin: { ...base.idpLogin!, certificate } }
  const controller = new AbortController()
  t.after(() => controller.abort())
  const opened = Promise.withResolvers<void>()
  let acsUrl: URL | undefined

  const login = samlLogin(value, {
    timeoutMs: 5000,
    signal: controller.signal,
    onSamlAuthorize: async (_url, acs) => {
      acsUrl = acs
      opened.resolve()
    },
  })
  await opened.promise
  await delay(10)
  controller.abort()
  await assertPromptAbort(login)
  assert.ok(acsUrl)
  await assert.rejects(fetch(acsUrl, { method: "POST" }))
  assert.equal(exchanges, 0)
})

for (const encrypted of [false, true]) {
  test(`SAML login validates a ${encrypted ? "signed and encrypted" : "signed"} assertion for its request`, async (t) => {
    const cert = await readFile("test/fixtures/saml-idp-cert.pem", "utf8")
    const key = await readFile("test/fixtures/saml-idp-key.pem", "utf8")
    let exchange: URLSearchParams | undefined
    const endpoint = await http(t, async (req, res) => {
      exchange = new URLSearchParams(await body(req))
      json(res, {
        access_token: "saml-refresh",
        token_type: "N_A",
        issued_token_type: "urn:ietf:params:oauth:token-type:refresh_token",
      })
    })
    process.env.SAML_CLIENT_SECRET = "idp-secret"
    t.after(() => delete process.env.SAML_CLIENT_SECRET)
    const idp = IdentityProvider({
      entityID: "urn:fixture:identity-provider",
      signingCert: cert,
      privateKey: key,
      isAssertionEncrypted: encrypted,
      singleSignOnService: [{ Binding: Constants.namespace.binding.redirect, Location: "https://idp.example.com/sso" }],
      singleLogoutService: [{ Binding: Constants.namespace.binding.redirect, Location: "https://idp.example.com/slo" }],
    })
    let decryptionKeyFile: string | undefined
    if (encrypted) {
      const directory = await mkdtemp(join(tmpdir(), "opencode-mcp-saml-key-"))
      t.after(() => rm(directory, { recursive: true, force: true }))
      decryptionKeyFile = join(directory, "sp-key.pem")
      await writeFile(decryptionKeyFile, key, { mode: 0o600 })
    }
    const value: Enterprise = {
      ...config(`${endpoint}/token`),
      idpLogin: {
        ...config(`${endpoint}/token`).idpLogin!,
        certificate: cert,
        idpEntityId: "urn:fixture:identity-provider",
        entryPoint: "https://idp.example.com/sso",
        spEntityId: "https://sp.example.com",
        audience: "https://sp.example.com",
        wantAssertionsSigned: true,
        ...(decryptionKeyFile ? { decryptionKeyFile } : {}),
      },
    }
    const refresh = await samlLogin(value, {
      timeoutMs: 10000,
      onSamlAuthorize: async (url, acs) => {
        const relayState = url.searchParams.get("RelayState")!
        const requestXml = inflateRawSync(Buffer.from(url.searchParams.get("SAMLRequest")!, "base64")).toString()
        const id = /\bID="([^"]+)"/.exec(requestXml)?.[1]
        assert.ok(id)
        const sp = ServiceProvider({
          entityID: "https://sp.example.com",
          assertionConsumerService: [{ Binding: Constants.namespace.binding.post, Location: acs.href }],
          wantAssertionsSigned: true,
          ...(encrypted ? { encryptCert: cert } : {}),
        })
        const response = await idp.createLoginResponse(sp, { extract: { request: { id } } }, "post", {
          email: "user@example.com",
        })
        const result = await fetch(acs, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ SAMLResponse: response.context, RelayState: relayState }),
        })
        assert.equal(result.status, 200)
      },
    })
    assert.equal(refresh, "saml-refresh")
    assert.equal(exchange?.get("subject_token_type"), "urn:ietf:params:oauth:token-type:saml2")
    assert.equal(exchange?.get("requested_token_type"), "urn:ietf:params:oauth:token-type:refresh_token")
    assert.match(Buffer.from(exchange!.get("subject_token")!, "base64").toString("utf8"), /<saml:Assertion/)
  })
}
