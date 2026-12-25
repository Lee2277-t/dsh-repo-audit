#!/usr/bin/env node
// Universal zero-dependency stdio MCP server for dsh-repo-audit.
// Works with ANY MCP-capable harness: Antigravity, Codex, Claude Code, Cursor,
// OpenCode, DeepSeek Harness (DSH), Windsurf, Cline, WorkBuddy, Qoder, etc.
//
// Supports both NDJSON (newline-delimited JSON-RPC 2.0) and Content-Length framing.

import { createAuditTool, createSecretScanTool } from '../lib/tools.js'

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'dsh-repo-audit', version: '1.2.0' }
const MAX_FRAME_BYTES = 8 * 1024 * 1024

const auditTool = createAuditTool({})
const secretTool = createSecretScanTool()

const TOOL_MAP = new Map([
  [auditTool.name, auditTool],
  [secretTool.name, secretTool],
])

function toInputSchema(parameters) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(parameters)) {
    properties[key] = {
      type: spec.type,
      description: spec.description,
    }
    if (spec.required) required.push(key)
  }
  return required.length ? { type: 'object', properties, required } : { type: 'object', properties }
}

const TOOL_LIST = [...TOOL_MAP.values()].map((t) => ({
  name: t.name,
  description: t.description,
  inputSchema: toInputSchema(t.parameters),
}))

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return null
  const { id, method, params } = msg
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
  if (method === 'initialize') {
    const reqVer = params?.protocolVersion
    const protocolVersion = PROTOCOL_VERSIONS.includes(reqVer) ? reqVer : PROTOCOL_VERSIONS[0]
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    }
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOL_LIST } }
  if (method === 'tools/call') {
    const name = params?.name
    const tool = TOOL_MAP.get(name)
    if (!tool) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown tool: ${String(name ?? '')}` },
      }
    }
    try {
      const value = await tool.execute(params?.arguments ?? {})
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: tool.output.render(params?.arguments ?? {}, value),
          isError: false,
        },
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: String(err?.message ?? err) }],
          isError: true,
        },
      }
    }
  }
  if (id === undefined) return null
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${String(method ?? '')}` },
  }
}

function writeFrame(obj, mode) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8')
  if (mode === 'content-length') {
    process.stdout.write(`Content-Length: ${payload.length}\r\n\r\n`)
    process.stdout.write(payload)
  } else {
    process.stdout.write(payload)
    process.stdout.write('\n')
  }
}

let buffer = Buffer.alloc(0)
let detectedMode = null
let queue = Promise.resolve()

function enqueue(raw, mode) {
  queue = queue.then(async () => {
    let msg
    try {
      msg = JSON.parse(raw)
    } catch {
      writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, mode)
      return
    }
    const resp = await handleMessage(msg)
    if (resp) writeFrame(resp, mode)
  }).catch(() => {})
}

function drain() {
  while (buffer.length > 0) {
    if (buffer.length > MAX_FRAME_BYTES) {
      buffer = Buffer.alloc(0)
      return
    }
    const head = buffer.subarray(0, Math.min(32, buffer.length)).toString('ascii')
    if (/^Content-Length:/i.test(head)) {
      const sep = buffer.indexOf('\r\n\r\n')
      const lfSep = sep < 0 ? buffer.indexOf('\n\n') : -1
      const headerEnd = sep >= 0 ? sep : lfSep
      const delimLen = sep >= 0 ? 4 : 2
      if (headerEnd < 0) return
      const header = buffer.subarray(0, headerEnd).toString('ascii')
      const m = /Content-Length:\s*(\d+)/i.exec(header)
      if (!m) { buffer = buffer.subarray(headerEnd + delimLen); continue }
      const len = Number(m[1])
      if (buffer.length < headerEnd + delimLen + len) return
      const body = buffer.subarray(headerEnd + delimLen, headerEnd + delimLen + len).toString('utf8')
      buffer = buffer.subarray(headerEnd + delimLen + len)
      detectedMode = 'content-length'
      enqueue(body, detectedMode)
      continue
    }
    const nl = buffer.indexOf('\n')
    if (nl < 0) return
    const line = buffer.subarray(0, nl).toString('utf8').trim()
    buffer = buffer.subarray(nl + 1)
    if (!line) continue
    detectedMode = detectedMode ?? 'ndjson'
    enqueue(line, detectedMode)
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  drain()
})
process.stdin.on('end', () => {
  const rest = buffer.toString('utf8').trim()
  if (rest && !/^Content-Length:/i.test(rest)) {
    enqueue(rest, detectedMode ?? 'ndjson')
  }
})
