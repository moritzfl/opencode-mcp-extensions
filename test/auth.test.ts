import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { test, type TestContext } from "node:test"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import type { Auth } from "../src/shared/config.ts"
import { authExtensions } from "../src/auth/transport.ts"
import { body, context, discovery, distFile, http, json, mcp, prefix, stdio } from "./helpers.ts"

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
    const client = await stdio(t, distFile("proxy.js"), "OPENCODE_MCP_AUTH_CONFIG", {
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

async function proxyFixture(
  t: TestContext,
  limited: boolean,
  listedTools: unknown[] = [{ name: "hello", inputSchema: { type: "object" } }],
  listedEvents: unknown[] = [],
) {
  let discovers = 0
  let grants = 0
  let current = ""
  const auth = await http(t, async (req, res) => {
    if (req.method === "GET")
      return json(res, {
        issuer: auth,
        token_endpoint: `${auth}/token`,
        authorization_endpoint: `${auth}/authorize`,
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
      })
    await body(req)
    grants++
    current = `fixture-${grants}`
    json(res, { access_token: current, token_type: "Bearer", expires_in: 120 })
  })
  const url = await http(t, async (req, res) => {
    if (req.url?.startsWith("/.well-known")) return json(res, { resource: `${url}/mcp`, authorization_servers: [auth] })
    if (!current || req.headers.authorization !== `Bearer ${current}`)
      return json(res, {}, 401, {
        "www-authenticate": `Bearer resource_metadata="${url}/.well-known/oauth-protected-resource"`,
      })
    const { id, method } = JSON.parse(await body(req)) as { id?: unknown; method?: string }
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }
    if (method === "server/discover") {
      discovers++
      if (limited || discovers === 1) return json(res, { error: "slow down" }, 429)
      return json(res, {
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          ttlMs: 10000,
          cacheScope: "private",
          ...discovery({ [authExtensions["client-credentials"]]: {} }),
        },
      })
    }
    if (method === "tools/list")
      return json(res, {
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          ttlMs: 10000,
          cacheScope: "private",
          tools: listedTools,
        },
      })
    if (method === "events/list")
      return json(res, {
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          ttlMs: 10000,
          cacheScope: "private",
          events: listedEvents,
        },
      })
    if (method === "tools/call")
      return json(res, {
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          ttlMs: 10000,
          cacheScope: "private",
          content: [{ type: "text", text: "hello" }],
        },
      })
    return json(res, { jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } })
  })
  const config: Auth = {
    type: "client-credentials",
    issuer: auth,
    clientId: "test-app",
    secretEnv: "PROXY_RETRY_SECRET",
  }
  return { url, config, discovers: () => discovers }
}

test("auth proxy retries a temporary upstream version-check failure", async (t) => {
  const previous = process.env.PROXY_RETRY_SECRET
  process.env.PROXY_RETRY_SECRET = randomBytes(24).toString("base64")
  t.after(() => {
    if (previous === undefined) delete process.env.PROXY_RETRY_SECRET
    else process.env.PROXY_RETRY_SECRET = previous
  })
  const fixture = await proxyFixture(t, false)
  const client = await stdio(t, distFile("proxy.js"), "OPENCODE_MCP_AUTH_CONFIG", {
    url: `${fixture.url}/mcp`,
    auth: fixture.config,
  })
  assert.equal((await client.listTools()).tools[0].name, "hello")
  assert.equal(fixture.discovers(), 2)
})

test("auth proxy keeps the upstream status in a version-check error reply", async (t) => {
  const previous = process.env.PROXY_RETRY_SECRET
  process.env.PROXY_RETRY_SECRET = randomBytes(24).toString("base64")
  t.after(() => {
    if (previous === undefined) delete process.env.PROXY_RETRY_SECRET
    else process.env.PROXY_RETRY_SECRET = previous
  })
  const fixture = await proxyFixture(t, true)
  const child = spawn(process.execPath, [distFile("proxy.js")], {
    env: {
      ...process.env,
      OPENCODE_MCP_AUTH_CONFIG: JSON.stringify({ url: `${fixture.url}/mcp`, auth: fixture.config }),
    },
    stdio: "pipe",
  })
  t.after(() => child.kill())
  const response = new Promise<Record<string, { code: number; message: string; data?: Record<string, unknown> }>>(
    (resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for the proxy reply.")), 10000)
      createInterface({ input: child.stdout }).once("line", (line) => {
        clearTimeout(timer)
        resolve(JSON.parse(line) as never)
      })
    },
  )
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }) + "\n")
  const reply = await response
  assert.equal(fixture.discovers(), 3)
  assert.equal(reply.error.data?.status, 429)
  assert.match(reply.error.message, /429/)
  assert.match(JSON.stringify(reply.error.data), /slow down/)
})

test("auth proxy forwards malformed tool and event list entries without exiting", async (t) => {
  const previous = process.env.PROXY_RETRY_SECRET
  process.env.PROXY_RETRY_SECRET = randomBytes(24).toString("base64")
  t.after(() => {
    if (previous === undefined) delete process.env.PROXY_RETRY_SECRET
    else process.env.PROXY_RETRY_SECRET = previous
  })
  const listedTools: unknown[] = [
    null,
    "malformed",
    { inputSchema: { type: "object" } },
    { name: "noschema" },
    { name: 42, inputSchema: { type: "object" } },
    { name: "hello", inputSchema: { type: "object" } },
  ]
  const listedEvents: unknown[] = [null, { name: "ready", inputSchema: { type: "object" } }, "malformed"]
  const fixture = await proxyFixture(t, false, listedTools, listedEvents)
  const child = spawn(process.execPath, [distFile("proxy.js")], {
    env: {
      ...process.env,
      OPENCODE_MCP_AUTH_CONFIG: JSON.stringify({ url: `${fixture.url}/mcp`, auth: fixture.config }),
    },
    stdio: "pipe",
  })
  t.after(() => child.kill())
  let stderr = ""
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  const queued: string[] = []
  const waiters: ((line: string) => void)[] = []
  createInterface({ input: child.stdout }).on("line", (line) => {
    const waiter = waiters.shift()
    if (waiter) waiter(line)
    else queued.push(line)
  })
  type Reply = { result?: { tools?: unknown; events?: unknown; content?: unknown }; error?: unknown }
  async function request(id: number, method: string, params: Record<string, unknown>): Promise<Reply> {
    const queuedLine = queued.shift()
    const next =
      queuedLine !== undefined ? Promise.resolve(queuedLine) : new Promise<string>((resolve) => waiters.push(resolve))
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for the proxy reply. ${stderr}`)), 10000)
    })
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
    try {
      return JSON.parse(await Promise.race([next, timeout])) as Reply
    } finally {
      clearTimeout(timer)
    }
  }

  const discovered = await request(1, "server/discover", {})
  assert.equal(discovered.error, undefined, JSON.stringify(discovered))
  const toolsReply = await request(2, "tools/list", {})
  assert.deepEqual(toolsReply.result?.tools, listedTools)
  const eventsReply = await request(3, "events/list", {})
  assert.deepEqual(eventsReply.result?.events, listedEvents)
  const callReply = await request(4, "tools/call", { name: "hello", arguments: {} })
  assert.deepEqual(callReply.result?.content, [{ type: "text", text: "hello" }])
  assert.equal(child.exitCode, null)
})

test("an auth server named browse replaces the automatic browse server", async (t) => {
  const automatic = {
    type: "local",
    command: ["/usr/local/bin/browse", "mcp"],
    cwd: "/home/test",
    pool: true,
    environment: { OPENCODE_BROWSER_RUNTIME: "auto-update" },
  }
  const options = {
    "client-credentials": {
      servers: {
        browse: {
          url: "https://tools.example.com/mcp",
          auth: {
            type: "client-credentials",
            issuer: "https://auth.example.com",
            clientId: "test-client",
            secretEnv: "TEST_BROWSE_SECRET",
          },
        },
      },
    },
  }
  const replaced = context(options)
  replaced.servers.set("browse", automatic)
  t.after(await replaced.load())
  assert.match(String((replaced.servers.get("browse") as { command: string[] }).command[1]), /proxy\.js$/)

  const direct = { type: "remote", url: "https://example.com/mcp" }
  const configured = context(options)
  configured.servers.set("browse", direct)
  t.after(await configured.load())
  const status = JSON.parse(await configured.run("mcp_extensions_status", {})) as {
    failed: { extension: string; error: string }[]
  }
  assert.deepEqual(
    status.failed.map(({ extension }) => extension),
    ["client-credentials"],
  )
  assert.match(status.failed[0].error, /already in use/)
  assert.deepEqual(configured.servers.get("browse"), direct)

  const disabled = { ...automatic, disabled: true }
  const turnedOff = context(options)
  turnedOff.servers.set("browse", disabled)
  t.after(await turnedOff.load())
  const turnedOffStatus = JSON.parse(await turnedOff.run("mcp_extensions_status", {})) as {
    failed: { extension: string; error: string }[]
  }
  assert.deepEqual(
    turnedOffStatus.failed.map(({ extension }) => extension),
    ["client-credentials"],
  )
  assert.match(turnedOffStatus.failed[0].error, /already in use/)
  assert.deepEqual(turnedOff.servers.get("browse"), disabled)
})
