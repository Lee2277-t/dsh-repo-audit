import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const mcpScript = path.join(repoRoot, 'bin', 'mcp-server.mjs')

const created = []
function tmpRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-audit-mcp-'))
  created.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  return dir
}
process.on('exit', () => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true })
})

function sendNdjson(messages) {
  const input = messages.map((m) => JSON.stringify(m)).join('\n') + '\n'
  const res = spawnSync(process.execPath, [mcpScript], { input, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])
}

function parseFramed(buf) {
  const out = []
  let off = 0
  while (off < buf.length) {
    const sep = buf.indexOf('\r\n\r\n', off)
    if (sep < 0) break
    const header = buf.subarray(off, sep).toString('ascii')
    const len = Number(/Content-Length:\s*(\d+)/i.exec(header)[1])
    out.push(JSON.parse(buf.subarray(sep + 4, sep + 4 + len).toString('utf8')))
    off = sep + 4 + len
  }
  return out
}

describe('universal stdio MCP server (bin/mcp-server.mjs)', () => {
  test('NDJSON: initialize, tools/list, tools/call (repo_audit + secret_scan), unknown tool', () => {
    const dir = tmpRepo({
      'README.md': '# demo\n',
      LICENSE: 'MIT\n',
      '.gitignore': 'node_modules/\n',
      '.env': `AWS_ACCESS_KEY_ID=${'AKIA' + 'IOSFODNN7EXAMPLE'}\n`,
    })
    const replies = sendNdjson([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'repo_audit', arguments: { path: dir } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'secret_scan', arguments: { path: dir } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'nope', arguments: {} } },
    ])
    assert.equal(replies.length, 5)
    assert.equal(replies[0].result.serverInfo.name, 'dsh-repo-audit')
    assert.deepEqual(replies[1].result.tools.map((t) => t.name).sort(), ['repo_audit', 'secret_scan'])
    assert.match(replies[2].result.content[0].text, /verdict: BLOCK/)
    assert.equal(JSON.parse(replies[3].result.content[0].text).findings, 1)
    assert.equal(replies[4].error.code, -32602)
  })

  test('Content-Length framing works identically', () => {
    const input = Buffer.concat([
      frame({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
      frame({ jsonrpc: '2.0', id: 11, method: 'ping' }),
    ])
    const res = spawnSync(process.execPath, [mcpScript], { input })
    assert.equal(res.status, 0)
    const replies = parseFramed(res.stdout)
    assert.equal(replies.length, 2)
    assert.equal(replies[0].id, 10)
    assert.equal(replies[0].result.protocolVersion, '2024-11-05')
    assert.equal(replies[1].id, 11)
  })
})
