import { App } from "@modelcontextprotocol/ext-apps"

const app = new App({ name: "fixture-chart", version: "1" }, {})
app.ontoolinput = ({ arguments: args }) => {
  document.body.dataset.year = String(args?.year)
}
app.ontoolresult = (result) => {
  const part = result.content?.[0]
  if (part?.type === "text") document.body.dataset.result = part.text
}
void app.connect().then(async () => {
  const result = await app.callServerTool({ name: "detail", arguments: {} })
  const part = result.content?.[0]
  if (part?.type === "text") document.querySelector("output")!.textContent = part.text
})
