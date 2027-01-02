import { Schema as S } from "effect"
import { keychainPassword } from "../auth/keychain.ts"

export function endpoint(value: string) {
  const url = new URL(value)
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (
    url.username ||
    url.password ||
    url.hash ||
    !(url.protocol === "https:" || (loopback && url.protocol === "http:"))
  ) {
    throw new Error("Use HTTPS (or HTTP on loopback), without URL credentials or a fragment.")
  }
  return url
}

export const address = S.String.check(
  S.makeFilter(
    (value) => {
      try {
        endpoint(value)
        return true
      } catch {
        return false
      }
    },
    { message: "Expected HTTPS URL or loopback HTTP URL" },
  ),
)
export const envName = S.String.check(S.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/))
export const text = S.String.check(S.isMinLength(1))
const common = { issuer: address, clientId: text, scope: S.optionalKey(S.String) }
export const credentials = S.Struct({
  type: S.Literal("client-credentials"),
  ...common,
  secretEnv: S.optionalKey(envName),
  privateKeyEnv: S.optionalKey(envName),
  algorithm: S.optionalKey(S.Literals(["RS256", "PS256", "ES256", "EdDSA"])),
}).check(
  S.makeFilter((v) => Boolean(v.secretEnv) !== Boolean(v.privateKeyEnv) || "Set either secretEnv or privateKeyEnv."),
)
export const login = S.Struct({
  issuer: address,
  scope: S.optionalKey(S.String),
  redirectUri: S.optionalKey(address),
  acrValues: S.optionalKey(S.String),
  loginHint: S.optionalKey(S.String),
  prompt: S.optionalKey(S.Literals(["none", "login", "consent", "select_account"])),
  maxAge: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))),
  mode: S.optionalKey(S.Literals(["browser", "device", "saml"])),
  cache: S.optionalKey(S.Literals(["auto", "keychain", "file"])),
  entryPoint: S.optionalKey(address),
  idpEntityId: S.optionalKey(text),
  certificate: S.optionalKey(text),
  certificateFile: S.optionalKey(text),
  decryptionKeyEnv: S.optionalKey(envName),
  decryptionKeyFile: S.optionalKey(text),
  spEntityId: S.optionalKey(text),
  acsUrl: S.optionalKey(address),
  audience: S.optionalKey(text),
  identifierFormat: S.optionalKey(S.String),
  forceAuthn: S.optionalKey(S.Boolean),
  wantAssertionsSigned: S.optionalKey(S.Boolean),
  wantAuthnResponseSigned: S.optionalKey(S.Boolean),
  validateInResponseTo: S.optionalKey(S.Literals(["always", "ifPresent", "never"])),
  acceptedClockSkewMs: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))),
  maxAssertionAgeMs: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))),
})
  .check(
    S.makeFilter((v) => {
      if (v.redirectUri && !isLoopbackCallback(v.redirectUri))
        return "Use an HTTP loopback redirect URI without a query."
      if (v.acsUrl && !isLoopbackCallback(v.acsUrl)) return "Use an HTTP loopback SAML ACS URL without a query."
    }),
  )
  .check(
    S.makeFilter(
      (v) =>
        v.mode !== "saml" || Boolean(v.entryPoint && v.spEntityId) || "SAML login requires entryPoint and spEntityId.",
    ),
  )
  .check(
    S.makeFilter(
      (v) =>
        v.mode !== "saml" ||
        Number(Boolean(v.certificate)) + Number(Boolean(v.certificateFile)) === 1 ||
        "Set exactly one of certificate or certificateFile for SAML login.",
    ),
  )
  .check(
    S.makeFilter(
      (v) =>
        v.mode !== "saml" ||
        Boolean(v.wantAssertionsSigned || v.wantAuthnResponseSigned) ||
        v.wantAssertionsSigned === undefined ||
        "Require either signed SAML assertions or signed SAML responses.",
    ),
  )
  .check(
    S.makeFilter(
      (v) => !(v.decryptionKeyEnv && v.decryptionKeyFile) || "Set either decryptionKeyEnv or decryptionKeyFile.",
    ),
  )

function isLoopbackCallback(value: string) {
  const url = URL.parse(value)
  return url?.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && !url.search
}

export const enterprise = S.Struct({
  type: S.Literal("enterprise-auth"),
  ...common,
  secretEnv: envName,
  idpTokenEndpoint: address,
  idpClientId: S.optionalKey(text),
  idpSecretEnv: S.optionalKey(envName),
  idTokenFile: S.optionalKey(text),
  idTokenEnv: S.optionalKey(envName),
  idpLogin: S.optionalKey(login),
})
  .check(
    S.makeFilter(
      (v) =>
        Number(Boolean(v.idTokenFile)) + Number(Boolean(v.idTokenEnv)) + Number(Boolean(v.idpLogin)) === 1 ||
        "Set exactly one of idTokenFile, idTokenEnv or idpLogin.",
    ),
  )
  .check(
    S.makeFilter(
      (v) =>
        Boolean(v.idpClientId) ||
        Boolean(v.idpLogin) ||
        "Set idpClientId, or use idpLogin to register the client dynamically.",
    ),
  )
  .check(
    S.makeFilter(
      (v) =>
        !v.idpLogin?.mode ||
        v.idpLogin.mode === "browser" ||
        Boolean(v.idpClientId) ||
        `${v.idpLogin.mode === "saml" ? "SAML" : "Device"} login requires idpClientId.`,
    ),
  )
export const auth = S.Union([credentials, enterprise])
export const remote = S.Struct({
  url: address,
  auth: S.optionalKey(auth),
  headersFromEnv: S.optionalKey(S.Record(S.String, envName)),
})
const local = S.Struct({
  command: S.NonEmptyArray(text),
  cwd: S.optionalKey(S.String),
  env: S.optionalKey(S.Array(envName)),
})
export const serverName = S.String.check(S.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/))
export const servers = S.Record(serverName, S.Union([remote, local]))
export type Servers = typeof servers.Type
export type Remote = typeof remote.Type
export type Auth = typeof auth.Type
export type Enterprise = typeof enterprise.Type
export type Login = typeof login.Type
export const strict = { onExcessProperty: "error" } as const

export function credential(name: string) {
  const value = Object.hasOwn(process.env, name) ? process.env[name] : undefined
  if (value) return { value, source: "environment" as const }
  const stored = keychainPassword(`secret:${name}`)
  if (stored) return { value: stored, source: "OS keychain" as const }
}

export function env(name: string) {
  const found = credential(name)
  if (found) return found.value
  throw new Error(`Missing environment variable ${name}.`)
}

/**
 * The host automatically registers a local `browse` server when the browse program is installed.
 * Its entry is marked as automatic so an explicitly configured plugin server named browse can
 * replace it, while a server the user configured directly as an MCP server keeps its name. An
 * automatic entry the user turned off with `disabled: true` is not replaceable either.
 */
export function automaticBrowse(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false
  const { type, command, environment, disabled } = entry as {
    type?: unknown
    command?: unknown
    environment?: unknown
    disabled?: unknown
  }
  if (disabled === true) return false
  if (
    environment &&
    typeof environment === "object" &&
    (environment as Record<string, unknown>).OPENCODE_BROWSER_RUNTIME === "auto-update"
  )
    return type === "local"
  if (type !== "local" || !Array.isArray(command)) return false
  const [bin, subcommand] = command
  if (typeof bin !== "string" || subcommand !== "mcp") return false
  const base = bin.split(/[\\/]/).pop()?.toLowerCase()
  return base === "browse" || base === "browse.exe"
}
