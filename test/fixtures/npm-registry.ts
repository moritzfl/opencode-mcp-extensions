import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import type { TestContext } from "node:test"
import { http, json } from "../helpers.ts"

export async function npmRegistry(t: TestContext, name: string, packages: { version: string; tarball: string }[]) {
  const artifacts = new Map(
    await Promise.all(packages.map(async ({ version, tarball }) => [version, await readFile(tarball)] as const)),
  )
  let latest = packages[0].version
  const downloads: string[] = []
  const url = await http(t, (req, res) => {
    const pathname = new URL(req.url ?? "", "http://localhost").pathname
    if (pathname === `/${name}`) return json(res, { name, "dist-tags": { latest }, versions })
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
