import assert from "node:assert/strict"
import { test } from "node:test"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import type { Auth } from "../src/shared/config.ts"
import { authExtensions } from "../src/auth/transport.ts"
import { body, discovery, http, json, mcp, pluginPath, prefix, stdio } from "./helpers.ts"

for (const kind of ["secret", "jwt", "enterprise"]) {
  test(`auth proxy (${kind}): issuer discovery, token renewal and native tool result`, async (t) => {
    const grants: string[] = [],
      calls: string[] = []
    let current = ""
    const assertion = randomBytes(24).toString("base64url")
    const idp = await http(t, async (req, res) => {
      const form = new URLSearchParams(await body(req))
      assert.equal(form.get("requested_token_type"), "urn:ietf:params:oauth:token-type:id-jag")
      assert.equal(form.get("subject_token"), process.env.TEST_ID_TOKEN)
      assert.equal(form.get("audience"), auth)
      json(res, {
        access_token: assertion,
        token_type: "N_A",
        issued_token_type: "urn:ietf:params:oauth:token-type:id-jag",
      })
    })
    const auth = await http(t, async (req, res) => {
      if (req.method === "GET")
        return json(res, {
          issuer: auth,
          token_endpoint: `${auth}/token`,
          authorization_endpoint: `${auth}/authorize`,
          response_types_supported: ["code"],
          token_endpoint_auth_methods_supported: ["client_secret_basic", "private_key_jwt"],
          grant_types_supported: ["client_credentials", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
        })
      const form = new URLSearchParams(await body(req))
      grants.push(form.get("grant_type")!)
      assert.equal(req.url, "/token")
      if (kind === "jwt") {
        const claims = JSON.parse(Buffer.from(form.get("client_assertion")!.split(".")[1], "base64url").toString())
        assert.equal(claims.aud, auth)
        assert.equal(claims.sub, "test-app")
      } else {
        assert.match(req.headers.authorization ?? "", /^Basic /)
        if (kind === "enterprise") assert.equal(form.get("assertion"), assertion)
      }
      current = `fixture-access-${grants.length}`
      json(res, { access_token: current, expires_in: 120, token_type: "Bearer" })
    })
    const type = kind === "enterprise" ? "enterprise-auth" : "client-credentials"
    const url = await http(t, async (req, res) => {
      if (req.url?.startsWith("/.well-known"))
        return json(res, { resource: `${url}/mcp`, authorization_servers: [auth] })
      if (!current || req.headers.authorization !== `Bearer ${current}`)
        return json(res, {}, 401, {
          "www-authenticate": `Bearer resource_metadata="${url}/.well-known/oauth-protected-resource"`,
        })
      return mcp(req, res, (method, params) => {
        const id = authExtensions[type]
        assert.ok(params._meta[prefix + "clientCapabilities"].extensions[id])
        if (method === "server/discover") return discovery({ [id]: {} })
        if (method === "tools/list") return { tools: [{ name: "hello", inputSchema: { type: "object" } }] }
        if (method === "tools/call") {
          calls.push(params.name)
          return { content: [{ type: "text", text: "hello" }] }
        }
      })
    })
    const keys = ["TEST_AUTH_SECRET", "TEST_ID_TOKEN", "TEST_MCP_PEM"]
    const old = keys.map((k) => process.env[k])
    t.after(() =>
      keys.forEach((k, i) => {
        if (old[i] === undefined) delete process.env[k]
        else process.env[k] = old[i]
      }),
    )
    process.env.TEST_AUTH_SECRET = randomBytes(24).toString("base64")
    let config: Auth
    if (kind === "enterprise") {
      process.env.TEST_ID_TOKEN = randomBytes(32).toString("base64url")
      config = {
        type: "enterprise-auth",
        issuer: auth,
        clientId: "test-app",
        secretEnv: "TEST_AUTH_SECRET",
        idTokenEnv: "TEST_ID_TOKEN",
        idpClientId: "idp-app",
        idpTokenEndpoint: `${idp}/token`,
      }
    } else if (kind === "jwt") {
      process.env.TEST_MCP_PEM = generateKeyPairSync("rsa", { modulusLength: 2048 })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString()
      config = { type: "client-credentials", issuer: auth, clientId: "test-app", privateKeyEnv: "TEST_MCP_PEM" }
    } else config = { type: "client-credentials", issuer: auth, clientId: "test-app", secretEnv: "TEST_AUTH_SECRET" }
    const client = await stdio(t, pluginPath(type, "proxy.js"), "OPENCODE_MCP_AUTH_CONFIG", {
      url: `${url}/mcp`,
      auth: config,
    })
    assert.equal((await client.listTools()).tools[0].name, "hello")
    const before = grants.length
    current = ""
    assert.deepEqual((await client.callTool({ name: "hello", arguments: {} })).content, [
      { type: "text", text: "hello" },
    ])
    assert.deepEqual(calls, ["hello"])
    assert.ok(before >= 1 && grants.length > before)
    assert.deepEqual(
      [...new Set(grants)],
      [kind === "enterprise" ? "urn:ietf:params:oauth:grant-type:jwt-bearer" : "client_credentials"],
    )
  })
}
