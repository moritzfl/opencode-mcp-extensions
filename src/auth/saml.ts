import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { SAML, ValidateInResponseTo } from "@node-saml/node-saml"
import type { FetchLike } from "@modelcontextprotocol/client"
import { endpoint, env, type Enterprise, type Login } from "../shared/config.ts"
import { type LoginOptions, type StoredTokens, tokenCache } from "./sso.ts"

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"])
const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange"
const SAML2 = "urn:ietf:params:oauth:token-type:saml2"
const REFRESH = "urn:ietf:params:oauth:token-type:refresh_token"
const ID_JAG = "urn:ietf:params:oauth:token-type:id-jag"

function openUrl(url: URL) {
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
  } catch {}
}

function scopeFor(login: Login, resourceScope?: string) {
  return [
    ...new Set(
      [...(login.scope ?? "").split(/\s+/), ...(resourceScope ?? "").split(/\s+/), "openid", "offline_access", "email"]
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ].join(" ")
}

function tokenFetch(config: Enterprise): FetchLike {
  const token = endpoint(config.idpTokenEndpoint)
  return (input, init = {}) => {
    const target = endpoint(input instanceof Request ? input.url : input.toString())
    if (target.href !== token.href) throw new Error("The SAML token endpoint redirected to an unconfigured origin.")
    return fetch(input, { ...init, redirect: "error" })
  }
}

async function postToken(config: Enterprise, fetchFn: FetchLike, body: URLSearchParams) {
  const clientId = config.idpClientId
  if (!clientId) throw new Error("SAML login requires idpClientId.")
  body.set("client_id", clientId)
  if (config.idpSecretEnv) body.set("client_secret", env(config.idpSecretEnv))
  const response = await fetchFn(endpoint(config.idpTokenEndpoint), {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body,
  })
  const value = (await response.json().catch(() => undefined)) as Record<string, unknown> | undefined
  if (!response.ok) {
    const error = typeof value?.error === "string" ? value.error : `HTTP ${response.status}`
    const description = typeof value?.error_description === "string" ? `: ${value.error_description}` : ""
    throw Object.assign(new Error(`SAML token exchange failed: ${error}${description}`), {
      code: error,
    })
  }
  return value
}

export async function exchangeSamlAssertion(config: Enterprise, assertion: string, fetchFn = tokenFetch(config)) {
  const login = config.idpLogin
  if (login?.mode !== "saml") throw new Error("SAML login is not configured.")
  const value = await postToken(
    config,
    fetchFn,
    new URLSearchParams({
      grant_type: TOKEN_EXCHANGE,
      subject_token: Buffer.from(assertion, "utf8").toString("base64"),
      subject_token_type: SAML2,
      requested_token_type: REFRESH,
      scope: scopeFor(login, config.scope),
    }),
  )
  if (value?.issued_token_type !== REFRESH || typeof value.access_token !== "string")
    throw new Error("The identity provider returned an invalid SAML refresh token response.")
  return value.access_token
}

export async function exchangeRefreshForJag(
  config: Enterprise,
  refreshToken: string,
  request: { audience: string; resource: string; scope?: string },
  fetchFn = tokenFetch(config),
) {
  const login = config.idpLogin
  if (login?.mode !== "saml") throw new Error("SAML login is not configured.")
  const value = await postToken(
    config,
    fetchFn,
    new URLSearchParams({
      grant_type: TOKEN_EXCHANGE,
      subject_token: refreshToken,
      subject_token_type: REFRESH,
      requested_token_type: ID_JAG,
      audience: request.audience,
      resource: request.resource,
      ...(request.scope ? { scope: request.scope } : {}),
    }),
  )
  if (typeof value?.access_token !== "string" || value.issued_token_type !== ID_JAG)
    throw new Error("The identity provider returned an invalid ID-JAG response.")
  return value.access_token
}

function acsUrl(login: Login) {
  const url = login.acsUrl ? endpoint(login.acsUrl) : new URL("http://127.0.0.1:0/saml/acs")
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname))
    throw new Error("The SAML ACS URL must use HTTP on a loopback address.")
  return url
}

async function acsServer(
  configured: URL,
  state: string,
  makeSaml: (callbackUrl: URL) => SAML,
  timeoutMs: number,
): Promise<{ url: URL; saml: SAML; assertion: Promise<string>; close(): Promise<void> }> {
  let settle: ((value: string) => void) | undefined
  let fail: ((error: Error) => void) | undefined
  const assertion = new Promise<string>((resolve, reject) => {
    settle = resolve
    fail = reject
  })
  const server = createServer()
  server.listen(
    Number(configured.port || 0),
    configured.hostname === "localhost" ? "127.0.0.1" : configured.hostname.replace(/^\[|\]$/g, ""),
  )
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve)
    server.once("error", reject)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Could not start the SAML ACS server.")
  const url = new URL(configured)
  url.port = String(address.port)
  const saml = makeSaml(url)
  server.on("request", async (request, response) => {
    if (request.method !== "POST" || new URL(request.url ?? "/", "http://127.0.0.1").pathname !== url.pathname) {
      response.writeHead(405).end()
      return
    }
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > 2 * 1024 * 1024) throw new Error("SAML response exceeds 2 MiB.")
        chunks.push(Buffer.from(chunk))
      }
      const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"))
      if (body.get("RelayState") !== state) throw new Error("SAML RelayState does not match this sign-in.")
      const samlResponse = body.get("SAMLResponse")
      if (!samlResponse) throw new Error("SAML response is missing.")
      const result = await saml.validatePostResponseAsync({ SAMLResponse: samlResponse })
      const value = result.profile?.getAssertionXml?.()
      if (!value) throw new Error("The identity provider did not return a verified SAML assertion.")
      response
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end("<!doctype html><meta charset=utf-8><title>Signed in</title><p>You can close this window.</p>")
      settle?.(value)
    } catch (error) {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("SAML sign-in failed.")
      fail?.(error instanceof Error ? error : new Error(String(error)))
    }
  })
  const timer = setTimeout(() => fail?.(new Error("Timed out waiting for the SAML sign-in.")), timeoutMs)
  timer.unref()
  return {
    url,
    saml,
    assertion,
    async close() {
      clearTimeout(timer)
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

export async function samlLogin(config: Enterprise, options: LoginOptions = {}): Promise<string> {
  const login = config.idpLogin
  if (login?.mode !== "saml") throw new Error("SAML login is not configured.")
  if (!login.entryPoint || !login.spEntityId) throw new Error("SAML login requires entryPoint and spEntityId.")
  const certificate = login.certificate
    ? login.certificate
    : login.certificateFile
      ? await readFile(login.certificateFile, "utf8")
      : undefined
  if (!certificate) throw new Error("SAML login requires an IdP certificate.")
  const decryptionKey = login.decryptionKeyEnv
    ? env(login.decryptionKeyEnv)
    : login.decryptionKeyFile
      ? await readFile(login.decryptionKeyFile, "utf8")
      : undefined
  const configured = acsUrl(login)
  const state = randomBytes(32).toString("base64url")
  const callback = await acsServer(
    configured,
    state,
    (callbackUrl) =>
      new SAML({
        entryPoint: login.entryPoint!,
        issuer: login.spEntityId!,
        idpIssuer: login.idpEntityId ?? login.issuer,
        callbackUrl: callbackUrl.href,
        idpCert: certificate,
        ...(decryptionKey ? { decryptionPvk: decryptionKey } : {}),
        audience: login.audience ?? login.spEntityId,
        identifierFormat: login.identifierFormat ?? null,
        forceAuthn: login.forceAuthn ?? false,
        wantAssertionsSigned: login.wantAssertionsSigned ?? true,
        wantAuthnResponseSigned: login.wantAuthnResponseSigned ?? false,
        validateInResponseTo:
          login.validateInResponseTo === "never"
            ? ValidateInResponseTo.never
            : login.validateInResponseTo === "ifPresent"
              ? ValidateInResponseTo.ifPresent
              : ValidateInResponseTo.always,
        acceptedClockSkewMs: login.acceptedClockSkewMs ?? 5000,
        maxAssertionAgeMs: login.maxAssertionAgeMs ?? 5 * 60_000,
      }),
    options.timeoutMs ?? 5 * 60_000,
  )
  try {
    const target = new URL(await callback.saml.getAuthorizeUrlAsync(state, {}))
    console.error(`Open this URL to sign in with SAML:\n${target.href}`)
    if (options.onSamlAuthorize) await options.onSamlAuthorize(target, callback.url)
    else await (options.open ?? openUrl)(target)
    const assertion = await callback.assertion
    return await exchangeSamlAssertion(config, assertion)
  } finally {
    await callback.close()
  }
}

function stored(refreshToken: string): StoredTokens {
  return { access_token: refreshToken, token_type: "N_A", refresh_token: refreshToken }
}

export async function samlJwtGrant(
  config: Enterprise,
  options: LoginOptions,
  request: { audience: string; resource: string; scope?: string },
) {
  const login = config.idpLogin
  if (login?.mode !== "saml") throw new Error("SAML login is not configured.")
  if (!config.idpClientId) throw new Error("SAML login requires idpClientId.")
  const cache = tokenCache(config)
  return cache.exclusiveToken(options, async () => {
    let refreshToken = (await cache.read(options))?.tokens?.refresh_token
    if (!refreshToken) {
      if (options.allowLogin === false) throw new Error("SAML sign-in required. Run /mcp-sso-login first.")
      refreshToken = await samlLogin(config, options)
      await cache.write(options, stored(refreshToken))
    }
    try {
      return await exchangeRefreshForJag(config, refreshToken, request)
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "invalid_grant") throw error
      await cache.write(options, undefined)
      if (options.allowLogin === false) throw new Error("SAML sign-in required. Run /mcp-sso-login first.")
      refreshToken = await samlLogin(config, options)
      await cache.write(options, stored(refreshToken))
      return exchangeRefreshForJag(config, refreshToken, request)
    }
  })
}
