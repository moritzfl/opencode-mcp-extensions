import assert from "node:assert/strict"
import { test } from "node:test"
import packageJson from "../package.json" with { type: "json" }
import { version } from "../src/shared/version.ts"

test("extension metadata follows the package version", () => {
  assert.equal(version, packageJson.version)
})
