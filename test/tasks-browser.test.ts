import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { chromium } from "playwright-core"
import { build } from "esbuild"
import { distFile, http } from "./helpers.ts"

test(
  "built Desktop bundle: task forms, session panel and Tasks opt-out",
  { skip: !process.env.TEST_CHROMIUM },
  async (t) => {
    const [host, plugin] = await Promise.all([
      build({
        entryPoints: ["test/fixtures/desktop-host.ts"],
        platform: "browser",
        bundle: true,
        format: "iife",
        write: false,
      }),
      readFile(distFile("gui-experimental.cjs"), "utf8"),
    ])
    const files: Record<string, [string, string]> = {
      "/": ["text/html", '<!doctype html><body><script src="/host.js"></script></body>'],
      "/host.js": ["text/javascript", host.outputFiles[0].text],
      "/plugin.cjs": ["text/javascript", plugin],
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

    await page.getByText("review: report", { exact: true }).waitFor()
    await page.getByRole("button", { name: "Request cancellation" }).click()
    await page.locator("body[data-task-cancel]").waitFor()
    assert.deepEqual(JSON.parse((await page.locator("body[data-task-cancel]").getAttribute("data-task-cancel"))!), {
      sessionID: "ses_view",
      handle: "task-fixture",
    })
    await page.evaluate(() => document.dispatchEvent(new Event("fixture-switch-session")))
    await page.getByText("No MCP tasks in this session.", { exact: true }).waitFor()
    assert.equal(await page.getByRole("button", { name: "Request cancellation" }).count(), 0)

    await page.goto(`${url}/?disable=tasks`)
    await page.locator("body[data-ready]").waitFor({ state: "attached" })
    assert.equal(await page.locator("[data-task-style], [data-task-form]").count(), 0)
    assert.equal(await page.getByRole("button", { name: "Request cancellation" }).count(), 0)
    assert.deepEqual(errors, [])
  },
)
