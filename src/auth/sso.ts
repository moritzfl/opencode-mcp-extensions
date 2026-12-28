import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { access, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import {
  buildDiscoveryUrls,
  discoverAuthorizationServerMetadata,
  registerClient,
  exchangeAuthorization,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  startAuthorization,
  type AuthorizationServerMetadata,
  type FetchLike,
  type OAuthClientInformationMixed,
  type OAuthTokens,
} from "@modelcontextprotocol/client"
import { endpoint, env, type Enterprise, type Login } from "../shared/config.ts"
import { decryptCache, encryptCache, newCacheKey, type EncryptedCache } from "./cache.ts"
import { keychainStore, type KeyStore } from "./keychain.ts"

const LOGIN_TIMEOUT_MS = 5 * 60_000
export const TOKEN_REQUEST_TIMEOUT_MS = 15_000
const EXPIRY_SKEW_SECONDS = 60
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])

export type StoredTokens = OAuthTokens & { issuer?: string }
type Cache = {
  version: 2
  identity: string
  tokens?: StoredTokens
  client?: OAuthClientInformationMixed
}
type Callback = { url: URL; wait(): Promise<{ code: string; iss?: string }>; close(): Promise<void> }
type OpenBrowser = (url: URL) => void | Promise<void>

export interface LoginOptions {
  /** Test hook. The default opens the platform browser. */
  open?: OpenBrowser
  /** Test hook. The default is a user cache file scoped to the sign-in configuration. */
  cacheFile?: string
  /** Test hook. The default uses the OS keychain. */
  keyStore?: KeyStore
  /** Test hook: receives the SAML AuthnRequest URL and the local ACS URL. */
  onSamlAuthorize?: (url: URL, acsUrl: URL) => void | Promise<void>
  timeoutMs?: number
  signal?: AbortSignal
  /** Allow interaction only for explicit sign-in. */
  allowLogin?: boolean
  server?: string
}

export class SsoSignInRequired extends Error {
  constructor(server?: string) {
    super(`SSO sign-in required. Run /mcp-sso-login${server ? ` ${server}` : ""}.`)
  }
}

function scopes(login: Login) {
  const values = new Set((login.scope ?? "openid offline_access").split(/\s+/).filter(Boolean))
  values.add("openid")
  return [...values].join(" ")
}

function cacheFile(identity: string) {
  const directory =
    process.env.XDG_CACHE_HOME ??
    (process.platform === "win32"
      ? (process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"))
      : join(homedir(), ".cache"))
  return join(directory, "opencode-mcp-extensions", `sso-${identity}.json`)
}

export function openBrowser(url: URL) {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url.href]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url.href]]
        : ["xdg-open", [url.href]]
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" })
    child.on("error", () => {})
    child.unref()
  } catch {
    // The URL was already printed to stderr; the user can open it manually.
  }
}

function allowedFetch(issuedBy: URL, tokenEndpoint: URL, signal?: AbortSignal): FetchLike {
  return (input, init = {}) => {
    const target = endpoint(input instanceof Request ? input.url : input.toString())
    if (target.origin !== issuedBy.origin && target.href !== tokenEndpoint.href)
      throw new Error("The identity provider referenced an unconfigured origin.")
    const deadline = AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS)
    const signals = [deadline, ...(signal ? [signal] : []), ...(init.signal ? [init.signal] : [])]
    return fetch(input, { ...init, redirect: "error", signal: AbortSignal.any(signals) })
  }
}

export async function bindLoopback(server: Server, configured: URL) {
  if (configured.protocol !== "http:" || !LOOPBACK_HOSTS.has(configured.hostname) || configured.search)
    throw new Error("The sign-in callback must use an HTTP loopback address without a query.")
  const { hostname, port } = configured
  const host = hostname === "localhost" ? "127.0.0.1" : hostname === "[::1]" ? "::1" : hostname
  const listening = once(server, "listening")
  server.listen(Number(port || 80), host)
  await listening
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Could not start the sign-in callback server.")
  const url = new URL(configured)
  url.port = String(address.port)
  return url
}

async function callbackServer(
  requested: URL | undefined,
  state: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Callback> {
  signal?.throwIfAborted()
  const configured = requested ?? new URL("http://127.0.0.1:0/callback")

  let settle: ((value: { code: string; iss?: string }) => void) | undefined
  let fail: ((error: unknown) => void) | undefined
  const result = new Promise<{ code: string; iss?: string }>((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  const server = createServer((request, response) => {
    const url = URL.parse(request.url ?? "/", "http://127.0.0.1")
    if (request.method !== "GET" || url?.pathname !== configured.pathname) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found.")
      return
    }
    if (url.searchParams.get("state") !== state) {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("Invalid sign-in response.")
      return
    }
    const error = url.searchParams.get("error")
    if (error) {
      response
        .writeHead(400, { "content-type": "text/plain; charset=utf-8" })
        .end("Sign-in failed. Return to OpenCode.")
      fail?.(new Error(`The identity provider returned ${error}.`))
      return
    }
    const code = url.searchParams.get("code")
    if (!code) {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("Invalid sign-in response.")
      fail?.(new Error("The identity provider returned an invalid sign-in response."))
      return
    }
    response
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(
        '<!doctype html><meta charset=utf-8><title>Signed in</title><body style="font-family:system-ui;margin:3rem"><h1>Signed in</h1><p>You can close this window and return to OpenCode.</p>',
      )
    const iss = url.searchParams.get("iss")
    settle?.({ code, ...(iss !== null ? { iss } : {}) })
  })

  const url = await bindLoopback(server, configured)
  const abort = () => fail?.(signal?.reason)
  if (signal?.aborted) abort()
  else signal?.addEventListener("abort", abort, { once: true })

  const timer = setTimeout(() => fail?.(new Error("Timed out waiting for the identity provider sign-in.")), timeoutMs)
  timer.unref()
  void result.catch(() => {})

  return {
    url,
    wait: () => result,
    close: async () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function decodeClaims(token: string) {
  const parts = token.split(".")
  if (parts.length !== 3) throw new Error("The identity provider returned an unsupported ID token.")
  try {
    return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>
  } catch {
    throw new Error("The identity provider returned an invalid ID token.")
  }
}

function audience(claims: Record<string, unknown>) {
  const value = claims.aud
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string")
  return []
}

function sameIssuer(actual: unknown, expected: string) {
  return actual === expected || actual === expected.replace(/\/$/, "") || `${String(actual)}/` === expected
}

function idToken(tokens: StoredTokens | undefined, issuer: string, clientId: string, nonce?: string) {
  const token = tokens?.id_token
  if (!token) throw new Error("The identity provider returned no ID token. Request the openid scope.")
  // OIDC Core 3.1.3.7 allows TLS server validation instead of an ID-token
  // signature check when the token arrives directly from the token endpoint.
  const claims = decodeClaims(token)
  if (!sameIssuer(claims.iss, issuer)) throw new Error("The identity provider returned an ID token for another issuer.")
  const values = audience(claims)
  if (!values.includes(clientId)) throw new Error("The identity provider returned an ID token for another client.")
  if ((values.length > 1 || claims.azp !== undefined) && claims.azp !== clientId)
    throw new Error("The identity provider returned an ID token authorized for another party.")
  if (typeof claims.exp !== "number" || claims.exp <= Date.now() / 1000 + EXPIRY_SKEW_SECONDS)
    throw new Error("The identity provider returned an expired ID token.")
  if (nonce !== undefined && claims.nonce !== nonce)
    throw new Error("The identity provider returned an ID token for another sign-in.")
  return token
}

function validToken(tokens: StoredTokens | undefined, issuer: string, clientId: string) {
  if (!tokens?.id_token) return
  try {
    return idToken(tokens, issuer, clientId)
  } catch {
    return
  }
}

export type CachedIdentity = {
  state: "missing" | "refreshable" | "expired" | "valid" | "invalid"
  refreshable: boolean
  expiresAt?: string
  storage: "keychain" | "file"
}

export function tokenCacheIdentity(config: Enterprise): string {
  const login = config.idpLogin
  if (!login) throw new Error("Missing idpLogin configuration.")
  const identity: unknown[] = [
    2,
    endpoint(login.issuer).href,
    endpoint(config.idpTokenEndpoint).href,
    config.idpClientId ?? null,
    login.mode ?? "browser",
    login.scope?.trim() || null,
    login.mode === "saml"
      ? [
          login.entryPoint,
          login.idpEntityId ?? login.issuer,
          login.spEntityId,
          login.audience ?? login.spEntityId,
          config.scope,
        ]
      : null,
  ]
  // Preserve the legacy key for unchanged default configs. Append only policy
  // fields that were not covered by that key; storage preference is irrelevant.
  const additionalPolicy = {
    redirectUri: login.redirectUri ? endpoint(login.redirectUri).href : undefined,
    acrValues: login.acrValues,
    loginHint: login.loginHint,
    prompt: login.prompt,
    maxAge: login.maxAge,
    forceAuthn: login.forceAuthn,
    wantAssertionsSigned: login.wantAssertionsSigned,
    wantAuthnResponseSigned: login.wantAuthnResponseSigned,
    validateInResponseTo: login.validateInResponseTo,
    acceptedClockSkewMs: login.acceptedClockSkewMs,
    maxAssertionAgeMs: login.maxAssertionAgeMs,
    identifierFormat: login.identifierFormat,
    acsUrl: login.acsUrl ? endpoint(login.acsUrl).href : undefined,
    certificate: login.certificate,
    certificateFile: login.certificateFile,
    decryptionKeyEnv: login.decryptionKeyEnv,
    decryptionKeyFile: login.decryptionKeyFile,
    resourceScope: login.mode === "saml" ? undefined : config.scope,
  }
  if (Object.values(additionalPolicy).some((value) => value !== undefined)) identity.push(additionalPolicy)
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex")
}

export function tokenCache(config: Enterprise) {
  const login = config.idpLogin
  if (!login) throw new Error("Missing idpLogin configuration.")
  return new TokenCache(login, tokenCacheIdentity(config))
}

export async function cachedIdentity(config: Enterprise, options: LoginOptions = {}): Promise<CachedIdentity> {
  if (!config.idpLogin) return { state: "missing", refreshable: false, storage: "file" }
  const cache = tokenCache(config)
  const cached = (await cache.needsMigration(options))
    ? await cache.exclusive(options, () => cache.readAndMigrate(options))
    : await cache.read(options)
  const storage = await cache.storage(options)
  const clientId = config.idpClientId ?? cached?.client?.client_id
  const tokens = cached?.tokens
  const refreshable = Boolean(tokens?.refresh_token)
  if (config.idpLogin.mode === "saml" || !tokens?.id_token || !clientId)
    return { state: refreshable ? "refreshable" : "missing", refreshable, storage }
  try {
    const claims = decodeClaims(tokens.id_token)
    if (typeof claims.exp !== "number" || !sameIssuer(claims.iss, endpoint(config.idpLogin.issuer).href))
      return { state: "invalid", refreshable, storage }
    const audiences = audience(claims)
    if (
      !audiences.includes(clientId) ||
      ((audiences.length > 1 || claims.azp !== undefined) && claims.azp !== clientId)
    )
      return { state: "invalid", refreshable, storage }
    const expiresAt = new Date(claims.exp * 1000).toISOString()
    return {
      state: claims.exp > Date.now() / 1000 + EXPIRY_SKEW_SECONDS ? "valid" : "expired",
      refreshable,
      storage,
      expiresAt,
    }
  } catch {
    return { state: "invalid", refreshable, storage }
  }
}

export async function forgetIdentity(config: Enterprise, options: LoginOptions = {}) {
  if (!config.idpLogin) return false
  const cache = tokenCache(config)
  return cache.exclusive(options, () => cache.remove(options))
}

async function readJson<T>(file: string): Promise<T | undefined> {
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  return JSON.parse(text) as T
}

async function exists(file: string) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

export class TokenCache {
  private readonly login: Login
  private readonly identity: string

  constructor(login: Login, identity: string) {
    this.login = login
    this.identity = identity
  }

  private paths(options: LoginOptions) {
    const file = options.cacheFile ?? cacheFile(this.identity)
    return { file, encrypted: `${file}.enc`, lock: `${file}.lock` }
  }

  private mode(options: LoginOptions) {
    if (options.cacheFile && options.keyStore === undefined) return "file"
    return this.login.cache ?? "auto"
  }

  private store(options: LoginOptions) {
    return options.keyStore ?? keychainStore(`sso-key:${this.identity}`)
  }

  private aad() {
    return `opencode-mcp-extensions:sso:v2:${this.identity}`
  }

  private validate(value: Cache | undefined) {
    if (!value || value.version !== 2 || value.identity !== this.identity) return
    return value
  }

  async storage(options: LoginOptions): Promise<"keychain" | "file"> {
    if (this.mode(options) === "file") return "file"
    return (await exists(this.paths(options).encrypted)) ? "keychain" : "file"
  }

  async needsMigration(options: LoginOptions) {
    return (
      this.mode(options) !== "file" &&
      !(await exists(this.paths(options).encrypted)) &&
      (await exists(this.paths(options).file))
    )
  }

  async read(options: LoginOptions): Promise<Cache | undefined> {
    const { file, encrypted } = this.paths(options)
    const protectedValue = this.mode(options) === "file" ? undefined : await readJson<EncryptedCache>(encrypted)
    if (protectedValue) {
      const store = this.store(options)
      if (!store) throw new Error("The SSO cache is encrypted but no OS keychain is available.")
      const key = await store.get()
      if (!key) throw new Error("The SSO cache key is missing from the OS keychain.")
      try {
        return this.validate(JSON.parse(decryptCache(protectedValue, key, this.aad())) as Cache)
      } catch {
        throw new Error("Could not decrypt the SSO cache.")
      }
    }

    return this.validate(await readJson<Cache>(file))
  }

  async readAndMigrate(options: LoginOptions) {
    const value = await this.read(options)
    if (value && (await this.needsMigration(options))) await this.write(options, value.tokens, value.client)
    return value
  }

  async write(
    options: LoginOptions,
    tokens: StoredTokens | undefined,
    client?: OAuthClientInformationMixed,
  ): Promise<"keychain" | "file"> {
    const { file, encrypted } = this.paths(options)
    const value = JSON.stringify(
      { version: 2, identity: this.identity, tokens, ...(client ? { client } : {}) },
      null,
      2,
    )
    if (this.mode(options) === "file") {
      await this.atomic(file, value, 0o600)
      return "file"
    }
    const store = this.store(options)
    const alreadyEncrypted = await exists(encrypted)
    let key: string
    try {
      if (!store) throw new Error("No persistent OS keychain is available.")
      const saved = await store.get()
      if (saved) key = saved
      else {
        if (alreadyEncrypted) throw new Error("The SSO cache key is missing from the OS keychain.")
        key = newCacheKey()
        await store.set(key)
      }
    } catch (error) {
      if (alreadyEncrypted || this.mode(options) === "keychain")
        throw new Error("Could not access the OS keychain for the SSO cache.", { cause: error })
      await this.atomic(file, value, 0o600)
      return "file"
    }
    await this.atomic(encrypted, JSON.stringify(encryptCache(value, key, this.aad())), 0o600)
    await rm(file, { force: true })
    return "keychain"
  }

  private async atomic(file: string, value: string, mode: number) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
    try {
      await writeFile(temporary, value, { mode, flag: "wx" })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
  }

  async remove(options: LoginOptions) {
    const { file, encrypted } = this.paths(options)
    const hadEncrypted = await exists(encrypted)
    const removed = hadEncrypted || (await exists(file))
    await rm(file, { force: true })
    await rm(encrypted, { force: true })
    if (this.mode(options) !== "file" || hadEncrypted)
      await this.store(options)
        ?.remove()
        .catch(() => {})
    return removed
  }

  async exclusive<T>(options: LoginOptions, run: () => Promise<T>): Promise<T> {
    const { lock } = this.paths(options)
    await mkdir(dirname(lock), { recursive: true, mode: 0o700 })
    const started = Date.now()
    const timeout = options.timeoutMs ?? LOGIN_TIMEOUT_MS
    for (;;) {
      options.signal?.throwIfAborted()
      let handle
      try {
        handle = await open(lock, "wx", 0o600)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        try {
          const pid = Number((await readFile(lock, "utf8")).trim())
          if (Number.isInteger(pid) && pid > 0) {
            try {
              process.kill(pid, 0)
            } catch (probe) {
              if ((probe as NodeJS.ErrnoException).code === "ESRCH") {
                await rm(lock, { force: true })
                continue
              }
            }
          } else if (Date.now() - (await stat(lock)).mtimeMs > timeout + 60_000) {
            await rm(lock, { force: true })
            continue
          }
        } catch {}
        if (Date.now() - started > timeout + 60_000)
          throw new Error("Timed out waiting for another OpenCode sign-in to finish.")
        await delay(250, undefined, { signal: options.signal })
        continue
      }
      try {
        await handle.writeFile(String(process.pid))
        return await run()
      } finally {
        await handle.close()
        await rm(lock, { force: true })
      }
    }
  }
}

export type InteractiveIdentity = (() => Promise<string>) & {
  clientId(): Promise<string>
  clientSecret(): Promise<string | undefined>
}

export function interactiveIdentity(config: Enterprise, options: LoginOptions = {}): InteractiveIdentity {
  const login = config.idpLogin
  if (!login) throw new Error("Missing idpLogin configuration.")
  const loginConfig = login
  const secret = config.idpSecretEnv ? env(config.idpSecretEnv) : undefined
  let client: OAuthClientInformationMixed | undefined = config.idpClientId
    ? { client_id: config.idpClientId, ...(secret ? { client_secret: secret } : {}) }
    : undefined
  const issuer = endpoint(loginConfig.issuer)
  const tokenEndpoint = endpoint(config.idpTokenEndpoint)
  const fetchFn = allowedFetch(issuer, tokenEndpoint, options.signal)
  const cache = tokenCache(config)
  const timeout = options.timeoutMs ?? LOGIN_TIMEOUT_MS
  const open = options.open ?? openBrowser
  const scope = scopes(loginConfig)
  let metadata: AuthorizationServerMetadata | undefined
  let pending: Promise<string> | undefined

  function requireClient() {
    if (!client) throw new Error("The IdP client is not registered. Sign in first.")
    return client
  }

  async function discover() {
    if (metadata) return metadata
    const found = await discoverAuthorizationServerMetadata(issuer, { fetchFn })
    if (!found) throw new Error(`Could not discover OpenID Connect endpoints at ${issuer}.`)
    if (loginConfig.mode === "device" && typeof Reflect.get(found, "device_authorization_endpoint") !== "string") {
      for (const candidate of buildDiscoveryUrls(issuer)) {
        const response = await fetchFn(candidate.url, { headers: { accept: "application/json" } }).catch(
          () => undefined,
        )
        if (!response?.ok) continue
        const document = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined
        const device = document?.device_authorization_endpoint
        if (typeof device === "string" && sameIssuer(document?.issuer, issuer.href)) {
          Object.assign(found, { device_authorization_endpoint: device })
          break
        }
      }
    }
    if (!found.authorization_endpoint && typeof Reflect.get(found, "device_authorization_endpoint") !== "string")
      throw new Error(`Could not discover OpenID Connect endpoints at ${issuer}.`)
    const value = { ...found, token_endpoint: tokenEndpoint.href }
    metadata = value
    return value
  }

  async function deviceSignIn(issuerMetadata: AuthorizationServerMetadata): Promise<StoredTokens> {
    const deviceEndpoint = Reflect.get(issuerMetadata, "device_authorization_endpoint")
    if (typeof deviceEndpoint !== "string")
      throw new Error("The identity provider does not publish a device authorization endpoint.")
    const authorization = endpoint(deviceEndpoint)
    const idpClient = requireClient()
    const verifier = randomBytes(32).toString("base64url")
    const deviceRequest = new URLSearchParams({
      client_id: idpClient.client_id,
      scope,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    })
    if (secret) deviceRequest.set("client_secret", secret)
    const response = await fetchFn(authorization, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: deviceRequest,
    })
    const data = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined
    if (!response.ok || !data)
      throw new Error(
        `The identity provider rejected the device authorization request (HTTP ${response.status})${
          typeof data?.error === "string" ? `: ${data.error}` : "."
        }`,
      )
    const deviceCode = data.device_code
    const userCode = data.user_code
    const verificationUri = data.verification_uri
    if (typeof deviceCode !== "string" || typeof userCode !== "string" || typeof verificationUri !== "string")
      throw new Error("The identity provider returned an invalid device authorization response.")
    const target = endpoint(
      typeof data.verification_uri_complete === "string" ? data.verification_uri_complete : verificationUri,
    )
    const lifetime = data.expires_in ?? 600
    const pollInterval = data.interval ?? 5
    if (
      typeof lifetime !== "number" ||
      !Number.isFinite(lifetime) ||
      lifetime <= 0 ||
      typeof pollInterval !== "number" ||
      !Number.isFinite(pollInterval) ||
      pollInterval <= 0
    )
      throw new Error("The identity provider returned invalid device authorization timing.")
    const deadline = Date.now() + Math.min(timeout, lifetime * 1000)
    console.error(`Open this URL to sign in to ${issuer.href} and enter code ${userCode}:\n${target.href}`)
    await open(target)
    let interval = Math.max(1, pollInterval)
    for (;;) {
      await delay(Math.max(0, Math.min(interval * 1000, deadline - Date.now())), undefined, {
        signal: options.signal,
      })
      if (Date.now() >= deadline) throw new Error("Timed out waiting for the identity provider sign-in.")
      const poll = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
        client_id: idpClient.client_id,
        code_verifier: verifier,
      })
      if (secret) poll.set("client_secret", secret)
      const result = await fetchFn(tokenEndpoint, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
        body: poll,
      })
      const tokens = (await result.json().catch(() => undefined)) as Record<string, unknown> | undefined
      if (result.ok) {
        if (!tokens || typeof tokens.access_token !== "string" || typeof tokens.token_type !== "string")
          throw new Error("The identity provider returned an invalid device token response.")
        return tokens as StoredTokens
      }
      const error = tokens?.error
      if (error === "authorization_pending") continue
      if (error === "slow_down") {
        interval += 5
        continue
      }
      throw new Error(`Device sign-in failed: ${typeof error === "string" ? error : `HTTP ${result.status}`}.`)
    }
  }

  async function signIn(issuerMetadata: AuthorizationServerMetadata) {
    if (loginConfig.mode === "device")
      return { tokens: await deviceSignIn(issuerMetadata), nonce: undefined, client: requireClient() }
    const state = randomBytes(32).toString("base64url")
    const nonce = randomBytes(32).toString("base64url")
    const callback = await callbackServer(
      loginConfig.redirectUri ? endpoint(loginConfig.redirectUri) : undefined,
      state,
      timeout,
      options.signal,
    )
    try {
      options.signal?.throwIfAborted()
      client ??= await registerClient(issuer, {
        metadata: issuerMetadata,
        clientMetadata: {
          client_name: "OpenCode MCP Extensions",
          redirect_uris: [callback.url.href],
          application_type: "native",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: secret ? "client_secret_post" : "none",
          ...(scope ? { scope } : {}),
        },
        scope,
        fetchFn,
      })
      const idpClient = requireClient()
      const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
        metadata: issuerMetadata,
        clientInformation: idpClient,
        redirectUrl: callback.url,
        scope,
        state,
      })
      authorizationUrl.searchParams.set("nonce", nonce)
      if (loginConfig.acrValues) authorizationUrl.searchParams.set("acr_values", loginConfig.acrValues)
      if (loginConfig.loginHint) authorizationUrl.searchParams.set("login_hint", loginConfig.loginHint)
      if (loginConfig.prompt) authorizationUrl.searchParams.set("prompt", loginConfig.prompt)
      if (loginConfig.maxAge !== undefined) authorizationUrl.searchParams.set("max_age", String(loginConfig.maxAge))
      endpoint(authorizationUrl.href)
      console.error(`Open this URL to sign in to ${issuer.href}:\n${authorizationUrl.href}`)
      await open(authorizationUrl)
      const result = await callback.wait()
      const tokens = await exchangeAuthorization(issuer, {
        metadata: issuerMetadata,
        clientInformation: idpClient,
        authorizationCode: result.code,
        iss: result.iss,
        codeVerifier,
        redirectUri: callback.url,
        fetchFn,
      })
      return { tokens, nonce, client: idpClient }
    } finally {
      await callback.close()
    }
  }

  async function resolve(): Promise<string> {
    const cached = await cache.read(options)
    if (!config.idpClientId) client = cached?.client
    const current = client ? validToken(cached?.tokens, issuer.href, client.client_id) : undefined
    if (current && !(await cache.needsMigration(options))) return current
    if (!current && !cached?.tokens?.refresh_token && !options.allowLogin) throw new SsoSignInRequired(options.server)

    return cache.exclusive(options, async () => {
      const latest = await cache.readAndMigrate(options)
      if (!config.idpClientId) client = latest?.client
      const valid = client ? validToken(latest?.tokens, issuer.href, client.client_id) : undefined
      if (valid) return valid

      if (!latest?.tokens?.refresh_token && !options.allowLogin) throw new SsoSignInRequired(options.server)
      const issuerMetadata = await discover()
      if (client && latest?.tokens?.refresh_token) {
        const idpClient = client
        try {
          const refreshed = await refreshAuthorization(issuer, {
            metadata: issuerMetadata,
            clientInformation: idpClient,
            refreshToken: latest.tokens.refresh_token,
            scope,
            fetchFn,
          })
          const tokens = {
            ...latest.tokens,
            ...refreshed,
            refresh_token: refreshed.refresh_token ?? latest.tokens.refresh_token,
            issuer: issuer.href,
          }
          let token: string | undefined
          try {
            token = idToken(tokens, issuer.href, idpClient.client_id)
          } catch {
            // A refresh may omit id_token. Reuse it only while it remains valid;
            // otherwise clear it and permit the explicit sign-in below.
            await cache.write(options, undefined, config.idpClientId ? undefined : client)
            if (!options.allowLogin) throw new SsoSignInRequired(options.server)
          }
          if (token) {
            await cache.write(options, tokens, config.idpClientId ? undefined : idpClient)
            return token
          }
        } catch (error) {
          if (!(
            error instanceof OAuthError &&
            (error.code === OAuthErrorCode.InvalidGrant ||
              error.code === OAuthErrorCode.InvalidClient ||
              error.code === OAuthErrorCode.UnauthorizedClient)
          ))
            throw error
          if (!config.idpClientId && error.code !== OAuthErrorCode.InvalidGrant) client = undefined
          await cache.write(options, undefined, config.idpClientId ? undefined : client)
        }
      }

      if (!options.allowLogin) throw new SsoSignInRequired(options.server)
      const { tokens, nonce, client: registered } = await signIn(issuerMetadata)
      client = registered
      const token = idToken(tokens, issuer.href, registered.client_id, nonce)
      await cache.write(options, { ...tokens, issuer: issuer.href }, config.idpClientId ? undefined : registered)
      return token
    })
  }

  const identity = (async () => {
    pending ??= resolve().finally(() => {
      pending = undefined
    })
    return pending
  }) as InteractiveIdentity
  identity.clientId = async () => {
    if (client) return client.client_id
    const cached = await cache.read(options)
    if (cached?.client) {
      client = cached.client
      return client.client_id
    }
    throw new Error("The IdP client is not registered. Run /mcp-sso-login first.")
  }
  identity.clientSecret = async () => {
    if (!client) {
      const cached = await cache.read(options)
      if (cached?.client) client = cached.client
    }
    return client?.client_secret
  }
  return identity
}
