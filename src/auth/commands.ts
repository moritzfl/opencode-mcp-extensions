import type { Plugin } from "@opencode/plugin"
import type { Enterprise, Remote } from "../shared/config.ts"
import { cacheSamlLogin } from "./saml.ts"
import { forgetIdentity, interactiveIdentity } from "./sso.ts"

const key = Symbol("SSO targets")

export function ssoTargets(ctx: Plugin.Context & { [key]?: Map<string, Enterprise> }) {
  return (ctx[key] ??= new Map())
}

export function registerSso(ctx: Plugin.Context, target: string, remote: Remote) {
  const auth = remote.auth
  if (auth?.type === "enterprise-auth" && auth.idpLogin) ssoTargets(ctx).set(target, auth)
}

export async function registerSsoCommands(ctx: Plugin.Context, targets: Map<string, Enterprise>) {
  if (!targets.size) return
  await ctx.command.transform((editor) => {
    for (const action of ["login", "logout"] as const) {
      const command = `mcp-sso-${action}`
      editor.add({
        name: command,
        description:
          action === "login"
            ? "Sign in to a configured enterprise MCP server: [server]"
            : "Remove an enterprise MCP server's cached identity: [server]",
        execute: async ({ sessionID, prompt }) => {
          const argument = prompt.text.trim()
          const matches = targets.has(argument)
            ? [argument]
            : [...targets.keys()].filter((name) => (argument ? name.split("/").at(-1) === argument : true))
          if (matches.length !== 1)
            throw new Error(`Usage: /${command} <server>. Choose one of: ${[...targets.keys()].join(", ")}.`)
          const name = matches[0]
          const auth = targets.get(name)!
          await ctx.permission.assert({ sessionID, action: `mcp_sso_${action}`, resources: [name] })
          let text: string
          if (action === "logout") {
            text = (await forgetIdentity(auth))
              ? `Removed the cached SSO identity for ${name}.`
              : `No cached SSO identity for ${name}.`
          } else {
            if (auth.idpLogin?.mode === "saml") await cacheSamlLogin(auth)
            else await interactiveIdentity(auth, { allowLogin: true })()
            text = `Signed in to ${name}. Retry the MCP connection if it is offline.`
          }
          await ctx.session.synthetic({ sessionID, text, resume: false })
        },
      })
    }
  })
}
