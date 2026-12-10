import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { Schema as S } from "effect"
import { registerProbe } from "../shared/diagnostics.ts"
import { address, auth, serverName, strict, type Auth } from "../shared/config.ts"
import { probeAuth } from "./diagnostic.ts"
import { cacheSamlLogin } from "./saml.ts"
import { forgetIdentity, interactiveIdentity } from "./sso.ts"

export function authPlugin(type: Auth["type"]) {
  const entry = S.Struct({
    url: address,
    auth,
    codemode: S.optionalKey(S.Boolean),
    protocol: S.optionalKey(S.Literals(["auto", "legacy", "2026-07-28"])),
  })
  const schema = S.Struct({ servers: S.optionalKey(S.Record(serverName, entry)) })
  return {
    id: `mcp-${type}`,
    async setup(ctx) {
      const definitions = S.decodeUnknownSync(schema, strict)(ctx.options).servers ?? {}
      for (const definition of Object.values(definitions)) {
        if (definition.auth.type !== type) throw new Error(`Expected ${type} authentication.`)
      }
      const proxy = fileURLToPath(new URL("./proxy.js", import.meta.url))
      await ctx.mcp.transform((editor) => {
        for (const name of Object.keys(definitions))
          if (editor.get(name)) throw new Error(`MCP server name "${name}" is already in use.`)
        for (const [name, { url, auth, codemode, protocol }] of Object.entries(definitions)) {
          editor.set(name, {
            type: "local",
            command: ["node", proxy],
            ...(codemode !== undefined ? { codemode } : {}),
            ...(protocol !== undefined ? { protocol } : {}),
            // Contains only configuration and names of secret sources. The helper
            // resolves the actual credentials in its own process.
            environment: { OPENCODE_MCP_AUTH_CONFIG: JSON.stringify({ url, auth }) },
          })
        }
      })
      const extension = `mcp-${type}`
      registerProbe(ctx, {
        extension,
        async run({ live, signal }) {
          return (
            await Promise.all(
              Object.entries(definitions).map(([name, definition]) =>
                probeAuth(extension, name, definition, live, signal),
              ),
            )
          ).flat()
        },
      })
      if (type === "enterprise-auth") {
        const names = Object.keys(definitions)
        const select = (text: string) => {
          const name = text.trim() || (names.length === 1 ? names[0] : "")
          if (!name) throw new Error("Usage: /mcp-sso-login <server>")
          const definition = definitions[name]
          if (!definition) throw new Error(`Unknown MCP server "${name}".`)
          if (definition.auth.type !== "enterprise-auth" || !definition.auth.idpLogin)
            throw new Error(`MCP server "${name}" does not use interactive SSO.`)
          return { name, auth: definition.auth }
        }
        await ctx.command.transform((editor) => {
          editor.add({
            name: "mcp-sso-login",
            description: "Sign in to an enterprise IdP for a configured MCP server: [server]",
            execute: async ({ sessionID, prompt }) => {
              const { name, auth } = select(prompt.text)
              await ctx.permission.assert({ sessionID, action: "mcp_sso_login", resources: [name] })
              if (auth.idpLogin?.mode === "saml") await cacheSamlLogin(auth)
              else await interactiveIdentity(auth)()
              await ctx.session.synthetic({
                sessionID,
                text: `Signed in to ${name} with ${auth.idpLogin!.issuer}.`,
                resume: false,
              })
            },
          })
          editor.add({
            name: "mcp-sso-logout",
            description: "Remove the cached SSO identity for a configured MCP server: [server]",
            execute: async ({ sessionID, prompt }) => {
              const { name, auth } = select(prompt.text)
              await ctx.permission.assert({ sessionID, action: "mcp_sso_logout", resources: [name] })
              const removed = await forgetIdentity(auth)
              await ctx.session.synthetic({
                sessionID,
                text: removed ? `Removed the cached SSO identity for ${name}.` : `No cached SSO identity for ${name}.`,
                resume: false,
              })
            },
          })
        })
      }
    },
  } satisfies Plugin.Plugin
}
