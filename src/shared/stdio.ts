import type { ChildProcess } from "node:child_process"
import {
  deserializeMessage,
  isJSONRPCResponse,
  ProtocolErrorCode,
  type JSONRPCMessage,
  type Transport,
} from "@modelcontextprotocol/client"
import { StdioClientTransport, type StdioServerParameters } from "@modelcontextprotocol/client/stdio"

const MAX_FRAME_BYTES = 16 * 1024 * 1024

/**
 * Stdio transport for configured local servers. The SDK transport spawns the
 * process and delivers valid replies, but its reader silently skips lines
 * that are not valid JSON-RPC messages. Watching the same stdout stream here
 * lets a complete reply after stray output still be delivered, and a malformed
 * reply settle its pending call with a parse error instead of a timeout.
 */
export class SalvagingStdioTransport implements Transport {
  onclose: Transport["onclose"]
  onerror: Transport["onerror"]
  onmessage: Transport["onmessage"]
  readonly #inner: StdioClientTransport
  readonly #server: string
  #pending: Buffer[] = []
  #pendingBytes = 0
  #closed = false
  readonly #decoder = new TextDecoder()

  constructor(server: string, params: StdioServerParameters) {
    this.#server = server
    this.#inner = new StdioClientTransport({ ...params, stderr: "ignore" })
  }

  // The SDK detects stdio by these accessors, and only for stdio does it treat
  // an unanswered probe as a legacy server.
  get pid() {
    return this.#inner.pid
  }

  get stderr() {
    return null
  }

  async start() {
    this.#inner.onmessage = (message) => this.onmessage?.(message)
    this.#inner.onerror = (error) => this.onerror?.(error)
    this.#inner.onclose = () => this.onclose?.()
    await this.#inner.start()
    const process = (this.#inner as unknown as { _process?: ChildProcess })._process
    process?.stdout?.on("data", (chunk: Buffer) => this.#receive(chunk))
    process?.stdout?.on("error", (error: Error) => this.onerror?.(error))
  }

  send(message: JSONRPCMessage) {
    return this.#inner.send(message)
  }

  async close() {
    this.#closed = true
    this.#pending = []
    this.#pendingBytes = 0
    await this.#inner.close()
  }

  #receive(chunk: Buffer) {
    let start = 0
    let newline = chunk.indexOf(10)
    while (newline !== -1 && !this.#closed) {
      const line = chunk.subarray(start, newline)
      const size = this.#pendingBytes + line.length
      if (size > MAX_FRAME_BYTES) return this.#oversized()
      this.#line(this.#pending.length === 0 ? line : Buffer.concat([...this.#pending, line], size))
      this.#pending = []
      this.#pendingBytes = 0
      start = newline + 1
      newline = chunk.indexOf(10, start)
    }
    if (start === chunk.length || this.#closed) return
    this.#pendingBytes += chunk.length - start
    if (this.#pendingBytes > MAX_FRAME_BYTES) return this.#oversized()
    this.#pending.push(start === 0 ? chunk : chunk.subarray(start))
  }

  #line(bytes: Buffer) {
    const text = this.#decoder.decode(bytes.at(-1) === 13 ? bytes.subarray(0, -1) : bytes)
    if (text.trim() === "") return
    try {
      // Valid replies are delivered by the SDK transport itself.
      deserializeMessage(text)
      return
    } catch (error) {
      if (this.#closed) return
      this.onerror?.(
        new Error(
          `Invalid MCP stdio message from ${this.#server}: ${error instanceof Error ? error.message : String(error)}`,
          {
            cause: error,
          },
        ),
      )
      const reply = salvageReply(text, error)
      if (reply) this.onmessage?.(reply)
    }
  }

  #oversized() {
    this.onerror?.(new Error(`MCP server ${this.#server} wrote more than 16 MiB to stdout without a message boundary`))
    void this.close()
  }
}

// The reply carried by a line that is not a valid message: the reply itself when other output precedes it, or an error
// for the request a malformed reply answers. Callers drop replies to requests that are not pending.
export function salvageReply(text: string, cause?: unknown): JSONRPCMessage | undefined {
  const first = text.search(/\S/)
  const pattern = /\{\s*"/g
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = match.index
    const rest = text.slice(start)
    if (start > 0) {
      // Only a complete reply counts here when stray output precedes it: this may be a log line quoting a message,
      // with the real reply still to come on the same line.
      try {
        const message = deserializeMessage(rest)
        if (isJSONRPCResponse(message)) return message
      } catch {}
      if (start !== first) continue
      // Whitespace before the reply is just a prefix; a malformed reply still answers a request.
    }
    const id = replyID(rest)
    if (id === undefined) continue
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: ProtocolErrorCode.ParseError,
        message: `MCP server sent an invalid reply${cause instanceof SyntaxError ? `: ${cause.message}` : ""}`,
      },
    }
  }
}

const isSpace = (char: string) => char === " " || char === "\t" || char === "\n" || char === "\r"
const isDelimiter = (char: string) =>
  isSpace(char) ||
  char === '"' ||
  char === "{" ||
  char === "}" ||
  char === "[" ||
  char === "]" ||
  char === ":" ||
  char === ","

/** Reads the top-level `id` of a malformed JSON-RPC reply; undefined for requests, notifications and other JSON. */
function replyID(text: string): string | number | undefined {
  let index = 0
  while (index < text.length && isSpace(text[index]!)) index++
  if (text[index] !== "{") return
  const keys = new Set<string>()
  let jsonrpc = ""
  let id: string | number | undefined
  let seenID = false
  let depth = 0
  let key = ""
  let previous = ""
  while (index < text.length) {
    const char = text[index]!
    if (isSpace(char)) {
      index++
      continue
    }
    let end = index + 1
    if (char === '"') {
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1
      // An unterminated string: the line was cut short.
      if (end >= text.length) break
      end++
    } else if (char !== "{" && char !== "[" && char !== "}" && char !== "]" && char !== ":" && char !== ",") {
      while (end < text.length && !isDelimiter(text[end]!)) end++
    }
    const token = text.slice(index, end)
    index = end

    if (token === "{" || token === "[") {
      depth++
      previous = token
      continue
    }
    if (token === "}" || token === "]") {
      depth--
      if (depth <= 0) break
      previous = token
      continue
    }
    if (depth !== 1) {
      previous = token
      continue
    }
    if (token === ":") {
      key = previous
      keys.add(key)
    } else if (previous === ":" && key === '"id"' && !seenID) {
      seenID = true
      let after = index
      while (after < text.length && isSpace(text[after]!)) after++
      const terminated = token.startsWith('"') || text[after] === "," || text[after] === "}"
      let value: unknown
      try {
        value = JSON.parse(token)
      } catch {
        value = undefined
      }
      if (
        terminated &&
        ((typeof value === "string" && value.trim() !== "") ||
          (typeof value === "number" && Number.isSafeInteger(value)))
      )
        id = value as string | number
    } else if (previous === ":" && key === '"jsonrpc"') {
      jsonrpc = token
    }
    previous = token
  }
  if (!keys.has('"jsonrpc"') || jsonrpc !== '"2.0"' || keys.has('"method"')) return
  if (!keys.has('"result"') && !keys.has('"error"')) return
  return id
}
