import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import type { TestContext } from "node:test"
import manifest from "../../package.json" with { type: "json" }
import { http, json } from "../helpers.ts"

export async function npmRegistry(t: TestContext, name: string, packages: { version: string; tarball: string }[]) {
  const artifacts = new Map(
    await Promise.all(packages.map(async ({ version, tarball }) => [version, await readFile(tarball)] as const)),
  )
  let latest = packages[0].version
  const downloads: string[] = []
  const url = await http(t, async (req, res) => {
    const pathname = new URL(req.url ?? "", "http://localhost").pathname
    if (pathname === `/${name}`) return json(res, { name, "dist-tags": { latest }, versions })
    // The test package shipments are local; its native dependency is installed from npm as in production.
    if (/^\/@napi-rs(?:%2f|\/)keyring(?:-[a-z\d-]+)?(?:\/-\/keyring(?:-[a-z\d-]+)?-[\d.]+\.tgz)?$/i.test(pathname)) {
      try {
        const upstream = await fetch(`https://registry.npmjs.org${pathname}`, { signal: AbortSignal.timeout(10000) })
        const data = Buffer.from(await upstream.arrayBuffer())
        res
          .writeHead(upstream.status, {
            "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
          })
          .end(data)
      } catch {
        json(res, { error: "Could not read the native dependency from npm." }, 502)
      }
      return
    }
    const version = /^\/tarballs\/(.+)\.tgz$/.exec(pathname)?.[1]
    const artifact = version && artifacts.get(version)
    if (!artifact) return json(res, {}, 404)
    downloads.push(version)
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(artifact)
  })
  const versions = Object.fromEntries(
    [...artifacts].map(([version, data]) => [
      version,
      {
        name,
        version,
        dependencies: manifest.dependencies,
        dist: {
          tarball: `${url}/tarballs/${version}.tgz`,
          integrity: `sha512-${createHash("sha512").update(data).digest("base64")}`,
          shasum: createHash("sha1").update(data).digest("hex"),
        },
      },
    ]),
  )
  return {
    url,
    downloads,
    promote(version: string) {
      if (!artifacts.has(version)) throw new Error(`Unknown fixture version: ${version}`)
      latest = version
    },
  }
}
