import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Schema as S } from "effect"
import { interactiveIdentity } from "../src/auth/sso.ts"
import { auth, strict, type Enterprise } from "../src/shared/config.ts"
import { body, http, json } from "./helpers.ts"

function jwt(claims: Record<string, unknown>) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.signature`
}

function claims(token: string) {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>
}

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
    idpLogin: { issuer: idp, scope: "openid offline_access" },
  }
  const identity = interactiveIdentity(config, {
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
  const refreshed = await identity()
  assert.notEqual(refreshed, first)
  assert.deepEqual(grants, ["authorization_code", "refresh_token"])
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
