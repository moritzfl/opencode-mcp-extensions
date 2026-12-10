import { readFile } from "node:fs/promises"
import { Client } from "@modelcontextprotocol/client"
import type { Check } from "../shared/diagnostics.ts"
import { credential, type Remote, type Servers } from "../shared/config.ts"
import { message } from "../shared/types.ts"
import { version } from "../shared/version.ts"
import { cachedIdentity, SsoSignInRequired } from "./sso.ts"
import { authExtensions, httpTransport } from "./transport.ts"

function check(extension: string, server: string, stage: string, status: Check["status"], text: string): Check {
  return { extension, server, stage, status, message: text }
}

export async function probeAuth(
  extension: string,
  server: string,
  definition: Remote,
  live: boolean,
  signal: AbortSignal,
  ssoTarget = server,
): Promise<Check[]> {
  const checks: Check[] = []
  let ready = true
  const sources = (names: (string | undefined)[]) => {
    for (const name of new Set(names)) {
      if (!name) continue
      const found = credential(name)
      if (found) checks.push(check(extension, server, "credential", "ok", `${name} is set via ${found.source}.`))
      else {
        ready = false
        checks.push(check(extension, server, "credential", "error", `Missing environment variable ${name}.`))
      }
    }
  }

  sources(Object.values(definition.headersFromEnv ?? {}))

  if (definition.auth?.type === "client-credentials") {
    sources([definition.auth.secretEnv, definition.auth.privateKeyEnv])
  } else if (definition.auth?.type === "enterprise-auth") {
    sources([definition.auth.secretEnv, definition.auth.idpSecretEnv])
    if (definition.auth.idTokenFile) {
      try {
        const token = (await readFile(definition.auth.idTokenFile, "utf8")).trim()
        if (!token) throw new Error("empty file")
        checks.push(check(extension, server, "identity", "ok", "ID token file is available."))
      } catch {
        ready = false
        checks.push(check(extension, server, "identity", "error", "ID token file is missing or empty."))
      }
    } else if (definition.auth.idTokenEnv) {
      const found = credential(definition.auth.idTokenEnv)
      if (found) checks.push(check(extension, server, "identity", "ok", `ID token is set via ${found.source}.`))
      else {
        ready = false
        checks.push(
          check(extension, server, "identity", "error", `Missing environment variable ${definition.auth.idTokenEnv}.`),
        )
      }
    } else {
      try {
        const identity = await cachedIdentity(definition.auth, { signal })
        const storage = identity.storage === "keychain" ? "OS keychain" : "file"
        if (identity.state === "valid")
          checks.push(
            check(
              extension,
              server,
              "identity",
              "ok",
              `SSO ${storage} cache is valid${identity.expiresAt ? ` until ${identity.expiresAt}` : ""}.`,
            ),
          )
        else if (identity.state === "expired" && identity.refreshable)
          checks.push(
            check(extension, server, "identity", "warn", `SSO ${storage} cache is expired; it will refresh on use.`),
          )
        else if (definition.auth.idpLogin?.mode === "saml" && identity.refreshable)
          checks.push(check(extension, server, "identity", "ok", `SAML refresh token is cached in the ${storage}.`))
        else if (identity.refreshable)
          checks.push(
            check(extension, server, "identity", "warn", `SSO ${storage} cache needs a token refresh before use.`),
          )
        else {
          ready = false
          checks.push(check(extension, server, "identity", "error", new SsoSignInRequired(ssoTarget).message))
        }
        if (identity.storage === "file" && definition.auth.idpLogin?.cache !== "file" && identity.state !== "missing")
          checks.push(
            check(
              extension,
              server,
              "storage",
              "warn",
              "The SSO cache is using the plaintext file fallback. Enable a persistent OS keychain or set idpLogin.cache explicitly.",
            ),
          )
      } catch (error) {
        ready = false
        checks.push(check(extension, server, "identity", "error", `SSO cache unavailable: ${message(error)}`))
      }
    }
  } else if (!definition.auth) {
    checks.push(check(extension, server, "configuration", "ok", "No authorization configured."))
  }

  if (!live || !ready) return checks

  const client = new Client(
    { name: "opencode-mcp-extensions", version },
    {
      versionNegotiation: { mode: "auto" },
      capabilities: definition.auth ? { extensions: { [authExtensions[definition.auth.type]]: {} } } : {},
    },
  )
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10000)])
  try {
    await client.connect(httpTransport(definition, { server: ssoTarget, signal: timeout }), { signal: timeout })
    const tools = client.getServerCapabilities()?.tools
      ? await client.listTools(undefined, { signal: timeout })
      : { tools: [] }
    checks.push(check(extension, server, "mcp", "ok", `Connected; ${tools.tools.length} tools available.`))
  } catch (error) {
    checks.push(check(extension, server, "mcp", "error", message(error)))
  } finally {
    await client.close().catch(() => {})
  }
  return checks
}

export async function probeServers(
  extension: string,
  definitions: Servers,
  live: boolean,
  signal: AbortSignal,
): Promise<Check[]> {
  return (
    await Promise.all(
      Object.entries(definitions).map(async ([name, definition]) => {
        if ("url" in definition)
          return probeAuth(extension, name, definition, live, signal, `${extension.slice(4)}/${name}`)
        return [check(extension, name, "configuration", "ok", "Local command is configured.")]
      }),
    )
  ).flat()
}
