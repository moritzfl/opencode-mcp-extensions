import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { randomBytes, createHash } from "node:crypto"
import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import type { PluginGuiOutput } from "@opencode/client"
import { discovery, distFile, http, json, mcp, prefix, until } from "./helpers.ts"
import { npmRegistry } from "./fixtures/npm-registry.ts"
import { authExtensions } from "../src/auth/transport.ts"

const cli = process.env.TEST_OPENCODE
async function service(
  t: TestContext,
  config: Record<string, unknown>,
  options: { home?: string; registry?: string } = {},
) {
  const home = options.home ?? (await realpath(await mkdtemp(join(tmpdir(), "opencode-mcp-test-"))))
  const directory = join(home, "project")
  const configDir = join(home, "config", "opencode")
  await mkdir(directory, { recursive: true })
  await mkdir(configDir, { recursive: true })
  await writeFile(join(configDir, "opencode.json"), JSON.stringify({ update: "disable", ...config }))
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
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    npm_config_registry: options.registry,
  }
  const child = spawn(cli!, ["--print-logs", "serve", "--hostname", "127.0.0.1", "--port", "0"], {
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
  const stop = async () => {
    child.kill()
    const deadline = setTimeout(() => child.kill("SIGKILL"), 5000).unref()
    try {
      await stopped
    } finally {
      clearTimeout(deadline)
    }
  }
  t.after(async () => {
    await stop()
    if (!options.home) await rm(home, { recursive: true, force: true })
  })
  const url = await until(() => log.match(/https?:\/\/127\.0\.0\.1:\d+/)?.[0], 15000).catch((cause) => {
    throw new Error(`OpenCode did not start:\n${log.slice(-3000)}`, { cause })
  })
  async function api<T>(path: string, payload?: unknown): Promise<T> {
    const endpoint = new URL(path, url)
    endpoint.searchParams.set("location[directory]", directory)
    const res = await fetch(endpoint, {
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
  async function raw(path: string) {
    const endpoint = new URL(path, url)
    endpoint.searchParams.set("location[directory]", directory)
    const res = await fetch(endpoint, {
      headers: {
        authorization: `Basic ${Buffer.from("opencode:" + password).toString("base64")}`,
        "accept-encoding": "identity",
      },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${(await res.text()).slice(0, 250)}`)
    return new Uint8Array(await res.arrayBuffer())
  }
  return { api, raw, home, stop, log: () => log.slice(-5000) }
}

const mcpFlags = (process.env.TEST_MCP_FLAGS ?? "mcp_apps").split(",").filter(Boolean)
const profiles = {
  default: {},
  experimental: { experimental: { all_flags: true, ...Object.fromEntries(mcpFlags.map((name) => [name, true])) } },
}
for (const [profile, settings] of Object.entries(profiles)) {
  test(
    `unmodified OpenCode (${profile}): native extension negotiation, Skills registry and App resources`,
    { skip: !cli },
    async (t) => {
      const advertised: Record<string, unknown>[] = [],
        paths: (string | undefined)[] = [],
        methods: string[] = []
      const uri = "skill://fixture/probe/SKILL.md"
      const text = "---\nname: probe\ndescription: Test skill\n---\nHello\n"
      const view = { uri: "ui://probe/chart", mimeType: "text/html;profile=mcp-app", text: "<p>Chart</p>" }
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
              tools: [{ name: "chart", inputSchema: { type: "object" }, _meta: { ui: { resourceUri: view.uri } } }],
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
          if (method === "resources/read" && params.uri === view.uri) return { contents: [view] }
        })
      })
      const { api: get } = await service(t, {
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
      const { data: uiFlags } = await get<{ data: Record<string, boolean> }>("/api/experimental/flag")
      const hasSkillsFlag = Object.hasOwn(uiFlags, "mcp_skills")
      const hasAppsFlag = Object.hasOwn(uiFlags, "mcp_apps")
      // Newer hosts remove flags when a capability becomes unconditional. Use
      // effective host behavior rather than assuming a particular default.
      const skills = hasSkillsFlag ? uiFlags.mcp_skills : true
      if (process.env.TEST_MCP_FLAGS !== undefined) {
        assert.equal(hasSkillsFlag, mcpFlags.includes("mcp_skills"))
        assert.equal(hasAppsFlag, mcpFlags.includes("mcp_apps"))
      }
      const expected = {
        [prefix + "events"]: {},
        ...(skills ? { [prefix + "skills"]: {} } : {}),
        ...(uiFlags.mcp_apps ? { [prefix + "ui"]: { mimeTypes: [view.mimeType] } } : {}),
      }
      assert.ok(advertised.length, "No client extension capabilities observed")
      t.diagnostic(
        `OpenCode ${version}, ${profile}, no third-party plugins: ${JSON.stringify(Object.assign({}, ...advertised))}`,
      )
      for (const extensions of advertised) assert.deepEqual(extensions, expected)
      const registered = async () =>
        (await get<{ data: { id: string }[] }>("/api/skill")).data.some((s) => s.id === "probe:probe")
      if (skills) await until(registered)
      else assert.equal(await registered(), false, "MCP Skills now available with default flags")
      assert.equal(methods.includes("skills/list"), skills)
      if (hasAppsFlag) {
        const { data: session } = await get<{ data: { id: string } }>("/api/session", {})
        const resource = get<{ data: { contents: unknown[] } }>("/api/experimental/mcp/probe/app/resource", {
          sessionID: session.id,
          uri: view.uri,
        })
        if (uiFlags.mcp_apps) assert.deepEqual((await resource).data.contents, [{ type: "text", ...view }])
        else await assert.rejects(resource, /HTTP 403/)
      }
      assert.deepEqual([...new Set(paths)], ["/mcp"])
    },
  )
}

const suite = "opencode-mcp-extensions"
const latest = `${suite}@latest`
const packedVersion = process.env.TEST_PLUGIN_VERSION
const tarball = process.env.TEST_PLUGIN_TARBALL
const updateVersion = process.env.TEST_PLUGIN_UPDATE_VERSION
const updateTarball = process.env.TEST_PLUGIN_UPDATE_TARBALL
const testSuite = cli && process.env.TEST_OPENCODE_NATIVE_ONLY !== "1"
type Service = Awaited<ReturnType<typeof service>>
type PluginInfo = {
  id?: string
  source: { type: "package"; target: string; version?: string; outdated?: boolean } | { type: "local" | "builtin" }
  features: { server?: true; gui?: true }
  state: { status: string; error?: string }
}
function loadSuite(service: Service, version?: string, target = latest) {
  return until(async () => {
    const { data } = await service.api<{ data: PluginInfo[] }>("/api/plugin")
    const plugin = data.find(
      (item) => item.id === suite || (item.source.type === "package" && item.source.target === target),
    )
    if (plugin?.state.status === "failed") assert.fail(`${JSON.stringify(plugin)}\n${service.log()}`)
    if (plugin?.state.status !== "active") return
    if (!version || (plugin.source.type === "package" && plugin.source.version === version)) return plugin
  }, 15000)
}

test(
  "clean OpenCode loads the suite idle, then applies extension options and serves its Desktop manifest",
  { skip: !testSuite },
  async (t) => {
    const requests: string[] = []
    const url = await http(t, (req, res) => {
      requests.push(req.url ?? "")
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
    const registry =
      tarball && packedVersion ? await npmRegistry(t, suite, [{ version: packedVersion, tarball }]) : undefined
    const targetPackage = registry ? latest : resolve(".")
    const idle = await service(
      t,
      { experimental: { remote_gui_plugins: true }, plugins: [{ package: targetPackage }] },
      { registry: registry?.url },
    )
    const plugin = await loadSuite(idle)
    assert.deepEqual(plugin.features, { server: true, gui: true })
    if (registry) {
      assert.deepEqual(plugin.source, { type: "package", target: latest, version: packedVersion })
      assert.deepEqual(registry.downloads, [packedVersion])
    }
    const gui = async (api: Service["api"]) => (await api<PluginGuiOutput>(`/api/plugin/gui?id=${suite}`)).data
    const initial = await gui(idle.api)
    assert.deepEqual(initial.options, {})
    assert.equal(await readFile(initial.manifest, "utf8"), await readFile(distFile("gui/plugin.toml"), "utf8"))
    assert.equal(
      await readFile(join(initial.directory, "init.js"), "utf8"),
      await readFile(distFile("gui/init.js"), "utf8"),
    )
    // Remote Desktop clients fetch the bundle from the server starting in 2.6.6. Newer hosts
    // serve it as a tar archive only with the remote GUI opt-in enabled for this host.
    const { data: flags } = await idle.api<{ data: Record<string, boolean> }>("/api/experimental/flag")
    if (Object.hasOwn(flags, "remote_gui_plugins")) {
      assert.equal(flags.remote_gui_plugins, true)
      const bundle = await idle.raw(`/api/experimental/plugin/${encodeURIComponent(suite)}/gui/bundle`)
      const decode = new TextDecoder()
      const field = (offset: number, length: number) =>
        decode
          .decode(bundle.subarray(offset, offset + length))
          .replace(/\0.*$/, "")
          .trim()
      const files = new Map<string, string>()
      for (let offset = 0; offset + 512 <= bundle.byteLength;) {
        if (bundle.subarray(offset, offset + 512).every((byte) => byte === 0)) break
        const size = Number.parseInt(field(offset + 124, 12) || "0", 8)
        const prefix = field(offset + 345, 155)
        const name = field(offset, 100)
        files.set(
          prefix ? `${prefix}/${name}` : name,
          decode.decode(bundle.subarray(offset + 512, offset + 512 + size)),
        )
        offset += 512 + Math.ceil(size / 512) * 512
      }
      for (const path of ["plugin.toml", "init.js", "locales/en.json", "locales/de.json"]) {
        assert.equal(
          files.get(path),
          await readFile(distFile(`gui/${path}`), "utf8"),
          `Missing remote Desktop file: ${path}`,
        )
      }
    }
    assert.deepEqual((await idle.api<ServerList>("/api/mcp")).data, [])
    assert.deepEqual(requests, [])
    const pending = (api: Service["api"]) => api("/api/rpc/mcp-tasks/pending", { input: { sessionID: "ses_probe" } })
    assert.deepEqual(await pending(idle.api), { output: { forms: [], checking: [] } })
    await assert.rejects(idle.api("/api/rpc/mcp-apps/view", { input: {} }), /rpc\.unavailable/)
    await idle.stop()

    // Reuse the installed package with a config that still contains the legacy Apps opt-out.
    const configured = { ...options, apps: false }
    const enabled = await service(
      t,
      { plugins: [{ package: targetPackage, options: configured }] },
      { home: idle.home, registry: registry?.url },
    )
    const get = enabled.api
    await loadSuite(enabled)
    const changed = await gui(get)
    assert.notEqual(changed.revision, initial.revision)
    assert.deepEqual(changed.options, configured)
    assert.deepEqual(await pending(get), { output: { forms: [], checking: [] } })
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
    const session = await get<{ data: { id: string } }>("/api/session", {
      permissions: [{ action: "mcp_card_*", resource: "*", effect: "allow" }],
    })
    const command = `/api/session/${session.data.id}/command`
    await get(command, { name: "mcp-card-connect", text: "chosen test org.example/probe" })
    await until(async () => (await connected()).includes("chosen"))
    await get(command, { name: "mcp-card-forget", text: "chosen" })
    assert.ok(!(await connected()).includes("chosen"))
    await enabled.stop()

    const allDisabled = {
      "server-cards": false,
      "client-credentials": false,
      "enterprise-auth": false,
      tasks: false,
      events: false,
    }
    const disabledHost = await service(
      t,
      { plugins: [{ package: targetPackage, options: allDisabled }] },
      { home: idle.home, registry: registry?.url },
    )
    const { api: getDisabled, stop } = disabledHost
    await loadSuite(disabledHost)
    const disabled = await gui(getDisabled)
    assert.notEqual(disabled.revision, changed.revision)
    assert.deepEqual(disabled.options, allDisabled)
    await assert.rejects(pending(getDisabled), /rpc\.unavailable/)
    assert.deepEqual((await getDisabled<ServerList>("/api/mcp")).data, [])
    await assert.rejects(
      getDisabled(command, { name: "mcp-card-connect", text: "chosen test org.example/probe" }),
      /404/,
    )
    if (registry) assert.deepEqual(registry.downloads, [packedVersion])
    await stop()
  },
)

test(
  "OpenCode installs packed revisions by name, follows @latest on startup and keeps exact pins",
  { skip: !testSuite || !tarball || !packedVersion || !updateTarball || !updateVersion },
  async (t) => {
    const registry = await npmRegistry(t, suite, [
      { version: packedVersion!, tarball: tarball! },
      { version: updateVersion!, tarball: updateTarball! },
    ])
    const latestConfig = { plugins: [{ package: latest, options: { tasks: false } }] }
    const first = await service(t, latestConfig, { registry: registry.url })
    const before = await loadSuite(first, packedVersion)
    assert.deepEqual(before.source, { type: "package", target: latest, version: packedVersion })
    const { data: oldGui } = await first.api<PluginGuiOutput>(`/api/plugin/gui?id=${suite}`)
    await first.stop()

    registry.promote(updateVersion!)
    const pinnedTarget = `${suite}@${packedVersion}`
    const pin = await service(t, { plugins: [{ package: pinnedTarget }] }, { registry: registry.url })
    const pinned = await loadSuite(pin, packedVersion, pinnedTarget)
    assert.deepEqual(pinned.source, { type: "package", target: pinnedTarget, version: packedVersion })
    const checked = await pin.api<{ data: PluginInfo[] }>("/api/plugin/check", { target: pinnedTarget })
    assert.deepEqual(checked.data.find((item) => item.id === suite)?.source, pinned.source)

    const following = await service(t, latestConfig, { home: first.home, registry: registry.url })
    try {
      await loadSuite(following, updateVersion)
      const checkedLatest = await following.api<{ data: PluginInfo[] }>("/api/plugin/check", { target: latest })
      const source = checkedLatest.data.find((item) => item.id === suite)?.source
      assert.equal(source?.type, "package")
      assert.equal(source.target, latest)
      assert.equal(source.version, updateVersion)
      assert.equal(source.outdated, undefined)
      assert.deepEqual(registry.downloads, [packedVersion, packedVersion, updateVersion])
      const { data: newGui } = await following.api<PluginGuiOutput>(`/api/plugin/gui?id=${suite}`)
      assert.notEqual(newGui.revision, oldGui.revision)
      assert.deepEqual(newGui.options, { tasks: false })
    } finally {
      await following.stop()
    }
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
      const { api: get } = await service(t, {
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
