import { readFile } from "node:fs/promises"
import {
  ClientCredentialsProvider,
  CrossAppAccessProvider,
  PrivateKeyJwtProvider,
  requestJwtAuthorizationGrant,
  StreamableHTTPClientTransport,
  type FetchLike,
} from "@modelcontextprotocol/client"
import { endpoint, env, type Auth, type Enterprise, type Remote } from "../shared/config.ts"
import { samlJwtGrant } from "./saml.ts"
import { interactiveIdentity } from "./sso.ts"

export const authExtensions = {
  "client-credentials": "io.modelcontextprotocol/oauth-client-credentials",
  "enterprise-auth": "io.modelcontextprotocol/enterprise-managed-authorization",
}

type Identity = (() => Promise<string>) & { clientId(): Promise<string>; clientSecret(): Promise<string | undefined> }

function staticIdentity(config: Enterprise): Identity {
  const identity = (async () => {
    const idToken = config.idTokenFile ? (await readFile(config.idTokenFile, "utf8")).trim() : env(config.idTokenEnv!)
    if (!idToken) throw new Error("No enterprise SSO identity assertion available.")
    return idToken
  }) as Identity
  identity.clientId = async () => {
    if (!config.idpClientId) throw new Error("Missing idpClientId.")
    return config.idpClientId
  }
  identity.clientSecret = async () => (config.idpSecretEnv ? env(config.idpSecretEnv) : undefined)
  return identity
}

type TransportOptions = { server?: string; signal?: AbortSignal }

function provider(config: Auth, fetchFn: FetchLike, options: TransportOptions) {
  const login = { server: options.server, signal: options.signal }
  const common = { clientId: config.clientId, scope: config.scope, expectedIssuer: config.issuer }
  if (config.type === "enterprise-auth") {
    const saml = config.idpLogin?.mode === "saml"
    const identity = saml ? undefined : config.idpLogin ? interactiveIdentity(config, login) : staticIdentity(config)
    return new CrossAppAccessProvider({
      ...common,
      clientSecret: env(config.secretEnv),
      async assertion({ authorizationServerUrl, resourceUrl, scope }) {
        if (new URL(authorizationServerUrl).href !== new URL(config.issuer).href)
          throw new Error("Unexpected MCP authorization server.")
        if (saml)
          return samlJwtGrant(config, login, {
            audience: config.issuer,
            resource: resourceUrl,
            scope: config.scope ?? scope,
          })
        if (!identity) throw new Error("Missing enterprise identity.")
        const idToken = await identity()
        const idpClientId = await identity.clientId()
        const idpClientSecret = await identity.clientSecret()
        const grant = await requestJwtAuthorizationGrant({
          tokenEndpoint: config.idpTokenEndpoint,
          idToken,
          audience: config.issuer,
          resource: resourceUrl,
          clientId: idpClientId,
          clientSecret: idpClientSecret,
          scope: config.scope ?? scope,
          fetchFn,
        })
        return grant.jwtAuthGrant
      },
    })
  }
  if (config.privateKeyEnv) {
    return new PrivateKeyJwtProvider({
      ...common,
      privateKey: env(config.privateKeyEnv),
      algorithm: config.algorithm ?? "RS256",
      claims: { aud: config.issuer },
    })
  }
  return new ClientCredentialsProvider({ ...common, clientSecret: env(config.secretEnv!) })
}

export function httpTransport(config: Remote, options: TransportOptions = {}) {
  const url = endpoint(config.url)
  const issuer = config.auth && endpoint(config.auth.issuer)
  const idp = config.auth?.type === "enterprise-auth" ? endpoint(config.auth.idpTokenEndpoint) : undefined
  const headers = new Headers()
  for (const [key, name] of Object.entries(config.headersFromEnv ?? {})) {
    if (config.auth) throw new Error("Use auth or headersFromEnv, not both.")
    headers.set(key, env(name))
  }
  // Discovery documents are remote input. Even an issuer stamp must not allow a
  // forged metadata document to send client secrets to the resource server.
  const fetchFn: FetchLike = async (input, init = {}) => {
    const target = endpoint(input instanceof Request ? input.url : input.toString())
    const method = init.method ?? "GET"
    const isMcp = target.href === url.href
    const isIssuer = target.origin === issuer?.origin
    const isIdp = target.href === idp?.href
    if (!isMcp && !isIssuer && !isIdp && !(method === "GET" && target.origin === url.origin)) {
      throw new Error("OAuth discovery referenced an unconfigured origin.")
    }
    if (init.body instanceof URLSearchParams && !isIssuer && !isIdp) throw new Error("Unexpected token endpoint.")
    const requestSignal = init.signal ?? (input instanceof Request ? input.signal : undefined)
    const signal =
      options.signal && requestSignal
        ? AbortSignal.any([options.signal, requestSignal])
        : (options.signal ?? requestSignal)
    const response = await fetch(input, { ...init, redirect: "error", signal })
    // A 408 or 429 answer to the version probe is a temporary failure, not evidence of a legacy server.
    // The SDK probe classifies statuses under 500 as legacy, so surface it as a failed probe instead and
    // let the caller retry the connection. Other requests keep the real HTTP error from the transport.
    if (isMcp && (response.status === 408 || response.status === 429) && discover(init.body)) {
      const text = await response.text().catch(() => "")
      throw Object.assign(
        new TypeError(
          `Version negotiation failed: the server answered the probe with HTTP ${response.status}${text ? `: ${text.slice(0, 1000)}` : ""}`,
        ),
        { status: response.status, data: { status: response.status, text } },
      )
    }
    return response
  }
  function discover(body: unknown) {
    if (typeof body !== "string") return false
    try {
      const parsed: unknown = JSON.parse(body)
      const message = Array.isArray(parsed) ? parsed[0] : parsed
      return !!message && typeof message === "object" && "method" in message && message.method === "server/discover"
    } catch {
      return false
    }
  }
  return new StreamableHTTPClientTransport(url, {
    ...(config.auth ? { authProvider: provider(config.auth, fetchFn, options) } : {}),
    requestInit: { headers },
    fetch: fetchFn,
    onInsufficientScope: "throw",
  })
}
