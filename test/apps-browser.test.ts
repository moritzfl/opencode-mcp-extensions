import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { chromium } from "playwright-core"
import { build } from "esbuild"
import { distFile, http } from "./helpers.ts"

test(
  "built Desktop bundle: sandboxed Apps, native task form RPC and independent opt-outs",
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
      readFile(distFile("gui-experimental.cjs"), "utf8"),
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
      const file = files[new URL(req.url ?? "", "http://localhost").pathname]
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

    // The sandbox proxy must not add its own scrollbar around the App.
    assert.equal(await sandbox.locator("html").evaluate((root) => root.scrollHeight - root.clientHeight), 0)

    // Desktop detaches the cached timeline without disposing its Solid components.
    const switchSession = () => page.evaluate(() => document.dispatchEvent(new Event("fixture-switch-session")))
    const originalFrame = (await page.locator("iframe").elementHandle())!
    await switchSession()
    assert.equal(await page.locator("iframe").count(), 0)
    await switchSession()
    await app.getByText("detail OK", { exact: true }).waitFor({ timeout: 10000 })
    assert.equal(await originalFrame.evaluate((frame) => frame.isConnected), false)
    await originalFrame.dispose()

    const question = page.locator("body[data-task-form]")
    await question.waitFor({ state: "attached" })
    const form = JSON.parse((await question.getAttribute("data-task-form"))!)
    assert.equal(form.metadata.kind, "question")
    assert.deepEqual(form.fields[0].options, [
      { value: "true", label: "Yes" },
      { value: "false", label: "No" },
    ])
    await page.evaluate(() => document.dispatchEvent(new Event("fixture-answer")))
    const answered = page.locator("body[data-task-reply]")
    await answered.waitFor({ state: "attached" })
    assert.deepEqual(JSON.parse((await answered.getAttribute("data-task-reply"))!), {
      sessionID: "ses_view",
      formID: "frm_fixture",
      handle: "task-fixture",
      answer: { notify: false },
    })

    await page.goto(`${url}/?panel=apps`)
    const fixtureButton = page.getByRole("button", { name: "Fixture App" })
    await fixtureButton.waitFor()
    await fixtureButton.click()
    const panelSandbox = page.frameLocator("iframe")
    await panelSandbox.frameLocator("iframe").getByText("detail OK", { exact: true }).waitFor({ timeout: 10000 })
    await switchSession()
    await page.getByText("No MCP Apps in this session.", { exact: true }).waitFor()
    assert.equal(await page.locator("iframe").count(), 0)
    await switchSession()
    await panelSandbox.frameLocator("iframe").getByText("detail OK", { exact: true }).waitFor({ timeout: 10000 })

    await page.goto(`${url}/?panel=tasks`)
    await page.getByText("review: report", { exact: true }).waitFor()
    await page.getByRole("button", { name: "Request cancellation" }).click()
    await page.locator("body[data-task-cancel]").waitFor()
    assert.deepEqual(JSON.parse((await page.locator("body[data-task-cancel]").getAttribute("data-task-cancel"))!), {
      sessionID: "ses_view",
      handle: "task-fixture",
    })
    await switchSession()
    await page.getByText("No MCP tasks in this session.", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "Request cancellation" }).count(), 0)

    await page.goto(`${url}/?disable=apps`)
    await question.waitFor({ state: "attached" })
    assert.equal(await page.locator("iframe").count(), 0)
    await page.goto(`${url}/?disable=tasks`)
    await app.getByText("detail OK", { exact: true }).waitFor()
    assert.equal(await page.locator("[data-task-style], [data-task-form]").count(), 0)
    assert.deepEqual(errors, [])
  },
)
