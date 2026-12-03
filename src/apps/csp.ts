import type { McpUiResourceCsp } from "@modelcontextprotocol/ext-apps/app-bridge"

const fields = ["resourceDomains", "connectDomains", "frameDomains", "baseUriDomains"] as const

/** Neither downloaded metadata nor the configuration is interpolated into a CSP directive verbatim. */
export function allowedCsp(requested: unknown, origins: readonly string[]): McpUiResourceCsp {
  const result: McpUiResourceCsp = {}
  if (typeof requested !== "object" || !requested) return result
  for (const field of fields) {
    const values: unknown = Reflect.get(requested, field)
    if (!Array.isArray(values)) continue
    const permitted = new Set<string>()
    for (const value of values) {
      if (typeof value !== "string" || !origins.includes(value)) continue
      try {
        const url = new URL(value)
        if (url.protocol === "https:" && url.origin === value) permitted.add(url.origin)
      } catch {
        /* Ignore malformed or unsupported origin patterns. */
      }
    }
    if (permitted.size) result[field] = [...permitted]
  }
  return result
}

export function policy(csp: McpUiResourceCsp = {}) {
  const assets = (csp.resourceDomains ?? []).join(" ")
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${assets}`,
    `style-src 'unsafe-inline' ${assets}`,
    `img-src data: blob: ${assets}`,
    `media-src data: blob: ${assets}`,
    `font-src data: ${assets}`,
    `connect-src ${csp.connectDomains?.join(" ") || "'none'"}`,
    `frame-src ${csp.frameDomains?.join(" ") || "'none'"}`,
    `base-uri ${csp.baseUriDomains?.join(" ") || "'none'"}`,
    "form-action 'none'",
    "object-src 'none'",
  ].join("; ")
}
