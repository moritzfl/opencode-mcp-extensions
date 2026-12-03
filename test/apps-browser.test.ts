import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { chromium } from "playwright-core"
import { build } from "esbuild"
import { http, pluginPath } from "./helpers.ts"

test(
  "built Desktop renderer: two isolated frames, SDK handshake, tool input, result and App callback",
  { skip: !process.env.TEST_CHROMIUM },
  async (t) => {
    async function bundle(entry: string) {
      const result = await build({
        entryPoints: [entry],
        platform: "browser",
        bundle: true,
        format: "iife",
        write: false,
      })
      return result.outputFiles[0].text
    }
    const [host, view, plugin] = await Promise.all([
      bundle("test/fixtures/desktop-host.ts"),
      bundle("test/fixtures/app-view.ts"),
      readFile(pluginPath("apps", "gui-experimental.cjs"), "utf8"),
    ])
    const hostPath = "/host.js"
    const files: Record<string, [string, string]> = {
      "/": ["text/html", `<!doctype html><body><script src="${hostPath}"></script></body>`],
      [hostPath]: ["text/javascript", host],
      "/plugin.cjs": ["text/javascript", plugin],
      "/view.html": [
        "text/html",
        `<output>Loading</output><script>${view.replaceAll("</script", "<\\/script")}</script>`,
      ],
    }
    const url = await http(t, (req, res) => {
      const file = files[req.url ?? ""]
      if (!file) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, { "content-type": file[0] }).end(file[1])
    })
    const browser = await chromium.launch({ executablePath: process.env.TEST_CHROMIUM, headless: true })
    t.after(() => browser.close())
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", (e) => errors.push(e.message))
    await page.goto(url)
    const sandbox = page.frameLocator("iframe")
    const app = sandbox.frameLocator("iframe")
    await app.getByText("detail OK", { exact: true }).waitFor({ timeout: 10000 })
    assert.equal(await app.locator("body").getAttribute("data-year"), "2026")
    assert.equal(await app.locator("body").getAttribute("data-result"), "Chart ready")
    assert.equal(await page.locator("iframe").getAttribute("sandbox"), "allow-scripts")
    assert.equal(await sandbox.locator("iframe").getAttribute("sandbox"), "allow-scripts")
    assert.equal(await sandbox.locator("body").evaluate(() => window.origin), "null")
    assert.deepEqual(await app.locator("body").evaluate(() => [window.origin, document.baseURI, document.referrer]), [
      "null",
      "about:blank",
      "",
    ])
    assert.deepEqual(errors, [])
  },
)
