import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { randomBytes, createHash } from "node:crypto"
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { discovery, http, json, mcp, prefix, until } from "./helpers.ts"
import { authExtensions } from "../src/auth/transport.ts"

const cli = process.env.TEST_OPENCODE
async function service(t: TestContext, config: Record<string, unknown>) {
  const home = await mkdtemp(join(tmpdir(), "opencode-mcp-test-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  const directory = join(home, "project")
  await mkdir(directory)
  const password = randomBytes(24).toString("hex")
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    MCP_TEST_FIXTURE_SECRET: randomBytes(24).toString("base64"),
    OPENCODE_PASSWORD: password,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ update: "disable", ...config }),
  }
  const child = spawn(cli!, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    env,
    cwd: directory,
    stdio: ["ignore", "pipe", "pipe"],
  })
  let log = ""
  child.stdout.on("data", (chunk) => {
    log += chunk
  })
  child.stderr.on("data", (chunk) => {
    log += chunk
  })
  const stopped = once(child, "close")
  t.after(async () => {
    child.kill()
    await stopped
  })
  const url = await until(() => log.match(/https?:\/\/127\.0\.0\.1:\d+/)?.[0], 15000)
  return async <T>(path: string, payload?: unknown): Promise<T> => {
    const res = await fetch(`${url}${path}?directory=${encodeURIComponent(directory)}`, {
      method: payload ? "POST" : "GET",
      headers: {
        authorization: `Basic ${Buffer.from("opencode:" + password).toString("base64")}`,
        "content-type": "application/json",
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${(await res.text()).slice(0, 250)}`)
    return (res.status === 204 ? undefined : await res.json()) as T
  }
}

const mcpFlags = (process.env.TEST_MCP_FLAGS ?? "mcp_skills").split(",").filter(Boolean)
const profiles = {
  default: {},
  experimental: { experimental: { all_flags: true, ...Object.fromEntries(mcpFlags.map((name) => [name, true])) } },
}
for (const [profile, settings] of Object.entries(profiles)) {
  test(
    `unmodified OpenCode (${profile}): native extension negotiation and skill registry`,
    { skip: !cli },
    async (t) => {
      const advertised: Record<string, unknown>[] = [],
        paths: (string | undefined)[] = [],
        methods: string[] = []
      const uri = "skill://fixture/probe/SKILL.md"
      const text = "---\nname: probe\ndescription: Test skill\n---\nHello\n"
      const server = await http(t, (req, res) => {
        paths.push(req.url)
        return mcp(req, res, (method, params) => {
          methods.push(method)
          const extensions = params?._meta?.[prefix + "clientCapabilities"]?.extensions
          if (extensions) advertised.push(extensions)
          if (method === "server/discover")
            return discovery(
              Object.fromEntries(
                [...["tasks", "skills", "events", "ui"].map((id) => prefix + id), ...Object.values(authExtensions)].map(
                  (id) => [id, {}],
                ),
              ),
            )
          if (method === "tools/list")
            return {
              tools: [
                { name: "chart", inputSchema: { type: "object" }, _meta: { ui: { resourceUri: "ui://probe/chart" } } },
              ],
            }
          if (method === "skills/list")
            return {
              skills: [
                {
                  uri,
                  frontmatter: { name: "probe", description: "Test skill" },
                  resources: [
                    {
                      uri,
                      size: Buffer.byteLength(text),
                      digest: "sha256:" + createHash("sha256").update(text).digest("hex"),
                    },
                  ],
                },
              ],
            }
          if (method === "resources/list") return { resources: [] }
          if (method === "resources/templates/list") return { resourceTemplates: [] }
        })
      })
      const get = await service(t, {
        ...settings,
        mcp: { servers: { probe: { type: "remote", url: `${server}/mcp`, oauth: false } } },
      })
      const version = (await get<{ version: string }>("/api/info")).version
      if (process.env.TEST_OPENCODE_VERSION)
        assert.equal(version, process.env.TEST_OPENCODE_VERSION, "Wrong release binary")
      await until(async () =>
        (await get<ServerList>("/api/mcp")).data.some((s) => s.name === "probe" && s.status.status === "connected"),
      )
      assert.ok(methods.includes("server/discover"))
      const expected =
        profile === "experimental" ? { [prefix + "events"]: {}, [prefix + "skills"]: {} } : { [prefix + "events"]: {} }
      assert.ok(advertised.length, "No client extension capabilities observed")
      t.diagnostic(
        `OpenCode ${version}, ${profile}, no third-party plugins: ${JSON.stringify(Object.assign({}, ...advertised))}`,
      )
      for (const extensions of advertised) assert.deepEqual(extensions, expected)
      const registered = async () =>
        (await get<{ data: { id: string }[] }>("/api/skill")).data.some((s) => s.id === "probe:probe")
      if (profile === "experimental") await until(registered)
      else assert.equal(await registered(), false, "MCP Skills now available with default flags")
      assert.equal(methods.includes("skills/list"), profile === "experimental")
      assert.deepEqual([...new Set(paths)], ["/mcp"])
    },
  )
}

test(
  "installed OpenCode resolves all six plugin packages and connects a server selected by card",
  { skip: !cli || process.env.TEST_OPENCODE_NATIVE_ONLY === "1" },
  async (t) => {
    const url = await http(t, (req, res) => {
      if (req.url === "/card")
        return json(res, {
          $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
          name: "org.example/probe",
          version: "1",
          description: "Fixture",
          remotes: [{ type: "streamable-http", url: `${url}/pinned`, supportedProtocolVersions: ["2026-07-28"] }],
        })
      return mcp(req, res, (method) => {
        if (method === "server/discover") {
          if (req.url === "/pinned") assert.equal(req.headers["mcp-protocol-version"], "2026-07-28")
          return discovery({})
        }
        return method === "tools/list" ? { tools: [] } : undefined
      })
    })
    const names = ["server-cards", "client-credentials", "enterprise-auth", "tasks", "apps", "events"]
    const target = `${url}/mcp`
    const base = { issuer: url, clientId: "test-app", secretEnv: "MCP_TEST_FIXTURE_SECRET" }
    const options: Record<string, object> = {
      "server-cards": {
        sources: { test: { url: `${url}/card` } },
        servers: { card: { source: "test", name: "org.example/probe", endpoint: `${url}/pinned` } },
      },
      "client-credentials": { servers: { machine: { url: target, auth: { ...base, type: "client-credentials" } } } },
      "enterprise-auth": {
        servers: {
          sso: {
            url: target,
            auth: {
              ...base,
              type: "enterprise-auth",
              idTokenEnv: "MCP_TEST_FIXTURE_SECRET",
              idpClientId: "test-sso",
              idpTokenEndpoint: `${url}/token`,
            },
          },
        },
      },
      events: { servers: { relay: { upstream: { url: target } } } },
    }
    const get = await service(t, {
      plugins: names.map((name) => ({ package: resolve(`dist/mcp-${name}`), options: options[name] ?? {} })),
    })
    const connected = async () =>
      (await get<ServerList>("/api/mcp")).data.filter((s) => s.status.status === "connected").map((s) => s.name)
    await until(async () => (await connected()).length === 4, 12000).catch(async (error) => {
      t.diagnostic(JSON.stringify(await get("/api/mcp")))
      const plugins = await get<{ data: { source: { type: string }; state: { status: string; error?: string } }[] }>(
        "/api/plugin",
      )
      t.diagnostic(JSON.stringify(plugins.data.filter((p) => p.state.status === "failed")))
      throw error
    })
    assert.deepEqual((await connected()).sort(), ["card", "machine", "relay", "sso"])
    const loaded = (await get<{ data: { id?: string; state: { status: string } }[] }>("/api/plugin")).data
    for (const name of names)
      assert.equal(
        loaded.find((p) => p.id === `mcp-${name}`)?.state.status,
        "active",
        `Missing or inactive ${name}: ${JSON.stringify(loaded.filter((p) => p.state.status === "failed"))}`,
      )
    const session = await get<{ data: { id: string } }>("/api/session", {
      permissions: [{ action: "mcp_card_*", resource: "*", effect: "allow" }],
    })
    const command = `/api/session/${session.data.id}/command`
    await get(command, { name: "mcp-card-connect", text: "chosen test org.example/probe" })
    await until(async () => (await connected()).includes("chosen"))
    await get(command, { name: "mcp-card-forget", text: "chosen" })
    assert.ok(!(await connected()).includes("chosen"))
  },
)

for (const [profile, settings] of Object.entries(profiles)) {
  test(
    `native MCP OAuth (${profile}): pre-registered client fields do not perform a headless machine grant`,
    { skip: !cli },
    async (t) => {
      const grants: (string | undefined)[] = []
      const url = await http(t, async (req, res) => {
        if (req.url === "/token") {
          grants.push(req.method)
          return json(res, {}, 400)
        }
        if (req.url?.includes("oauth-protected-resource"))
          return json(res, { resource: `${url}/mcp`, authorization_servers: [url] })
        if (req.url?.includes(".well-known"))
          return json(res, {
            issuer: url,
            token_endpoint: `${url}/token`,
            authorization_endpoint: `${url}/authorize`,
            grant_types_supported: ["client_credentials"],
            response_types_supported: ["code"],
            token_endpoint_auth_methods_supported: ["client_secret_basic"],
          })
        json(res, {}, 401, {
          "www-authenticate": `Bearer resource_metadata="${url}/.well-known/oauth-protected-resource"`,
        })
      })
      const get = await service(t, {
        ...settings,
        mcp: {
          servers: {
            machine: {
              type: "remote",
              url: `${url}/mcp`,
              oauth: { client_id: "machine", client_secret: "test-fixture" },
            },
          },
        },
      })
      await until(async () =>
        (await get<ServerList>("/api/mcp")).data.some((s) => s.name === "machine" && s.status.status === "needs_auth"),
      )
      assert.deepEqual(grants, [])
    },
  )
}
type ServerList = { data: { name: string; status: { status: string } }[] }
