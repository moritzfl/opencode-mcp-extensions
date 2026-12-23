import assert from "node:assert/strict"
import { test } from "node:test"
import { desktopTarget } from "../scripts/desktop-feed.ts"
import { desktopFeedEvidence } from "../scripts/drift/opencode.ts"

const x64 = "linux-x64-appimage"
const arm64 = "linux-arm64-appimage"
const oldTarget = { url: "https://example.org/2.6.6.AppImage", sha256: "a".repeat(64), size: 123 }
const newTarget = { url: "https://example.org/2.6.7.AppImage", sha256: "b".repeat(64), size: 456 }
const feed = {
  version: "2.6.7",
  metadata: {
    targets: { [x64]: newTarget },
    history: [{ version: "2.6.6", targets: { [x64]: oldTarget, [arm64]: oldTarget } }],
  },
}

test("Desktop feed resolves latest and historical targets without changing versions", () => {
  assert.deepEqual(desktopTarget(feed, "2.6.7", x64), newTarget)
  assert.deepEqual(desktopTarget(feed, "2.6.6", x64), oldTarget)
  assert.deepEqual(desktopTarget(feed, "2.6.6", arm64), oldTarget)
  assert.equal(desktopTarget(feed, "2.6.5", x64), undefined)
  assert.equal(desktopTarget(feed, "2.6.7", arm64), undefined)
})

test("Desktop feed supports legacy shapes and requires a checksummed URL", () => {
  assert.deepEqual(desktopTarget({ version: "1", targets: { [x64]: oldTarget } }, "1", x64), oldTarget)
  assert.deepEqual(desktopTarget({ history: [{ version: "1", targets: { [x64]: oldTarget } }] }, "1", x64), oldTarget)
  assert.equal(
    desktopTarget({ version: "1", targets: { [x64]: { ...oldTarget, sha256: "bad" } } }, "1", x64),
    undefined,
  )
  assert.equal(desktopTarget({ version: "1", targets: { [x64]: { ...oldTarget, url: "" } } }, "1", x64), undefined)
})

test("drift audit reports historical Desktop targets", async () => {
  const original = globalThis.fetch
  globalThis.fetch = Object.assign(async () => Response.json(feed), { preconnect: original.preconnect })
  try {
    const evidence = await desktopFeedEvidence("2.6.6")
    assert.match(evidence, /linux-x64-appimage: url=https:\/\/example\.org\/2\.6\.6\.AppImage/)
    assert.match(evidence, /linux-arm64-appimage: url=https:\/\/example\.org\/2\.6\.6\.AppImage/)
    assert.match(evidence, new RegExp(`sha256=${oldTarget.sha256}`))
  } finally {
    globalThis.fetch = original
  }
})
