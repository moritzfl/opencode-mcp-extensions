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
  mode: S.optionalKey(S.Literals(["browser", "device"])),
  cache: S.optionalKey(S.Literals(["auto", "keychain", "file"])),
}).check(
  S.makeFilter((v) => {
    if (!v.redirectUri) return true
    const url = new URL(v.redirectUri)
    return (
      (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) ||
      "Use an HTTP loopback redirect URI."
    )
  }),
)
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
      (v) => v.idpLogin?.mode !== "device" || Boolean(v.idpClientId) || "Device login requires idpClientId.",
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

export function env(name: string) {
  if (Object.hasOwn(process.env, name) && process.env[name]) return process.env[name]!
  const keychain = keychainPassword(`secret:${name}`)
  if (keychain) return keychain
  throw new Error(`Missing environment variable ${name}.`)
}
