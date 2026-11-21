// dsh-repo-audit —— 把一个目录送审「能不能公开」之前，先机器扫一遍。
//
// 工具：
//   repo_audit   全量体检：密钥、大文件、文档缺口、本机绝对路径、构建产物
//   secret_scan  只扫密钥，返回 JSON，适合放进 CI
//
// 设计取舍：
//   - 只报告「能用一句话解释清楚」的问题，不做风格检查。
//   - 密钥扫描给的是正则命中，不是判定；报告里必须能看见命中的原文片段，
//     否则用户没法自己复核。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'repo-audit'
export const inject = ['tools']

const MAX_FILES = 20000
const MAX_TEXT_BYTES = 512 * 1024

export const Config = Schema.object({
  largeFileMB: Schema.number().default(5).description('超过这个大小的文件会被列为「可能不该提交」。'),
  maxFindings: Schema.number().default(40).description('每类问题最多列出的条数。'),
})

// 常见的、可以在文本里出现的凭据特征。宁可多报，也不要漏报。
const SECRET_PATTERNS = [
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g],
  ['GitHub fine-grained PAT', /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9_-]{20,}\b/g],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Slack token', /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g],
  ['Private key block', /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/g],
  ['Bearer token literal', /Bearer\s+[A-Za-z0-9._-]{30,}/g],
  ['WeChat mini program secret', /\b[0-9a-f]{32}\b(?=[^\n]{0,40}(?:secret|appsecret))/gi],
]

// 常见的「本机路径泄漏」：真实用户名或项目目录出现在要公开的文件里。
const LEAK_PATTERNS = [
  ['Windows 用户目录', /[Cc]:[\\/]Users[\\/]([^\\/\s"']+)/g],
  ['Unix 用户目录', /\/home\/([^/\s"']+)/g],
  ['盘符绝对路径（反斜杠）', /(?<![<\w$])[A-Z]:\\(?:[^\s"'<>|]{2,})/g],
  ['盘符绝对路径（正斜杠）', /(?<![<\w$:])[A-Z]:\/(?:[^\s"'<>|]{3,})/g],
]

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', '.idea', '.vscode', '.cache', 'coverage',
  '.pnpm-store', '.dsh-cache',
])

const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.svgz',
  '.mp4', '.mov', '.mkv', '.webm', '.mp3', '.wav', '.ogg',
  '.zip', '.gz', '.7z', '.rar', '.tgz', '.pdf', '.docx', '.xlsx', '.pptx',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.woff', '.woff2', '.ttf', '.otf',
])

function expand(p) {
  let out = p
  if (out.startsWith('~')) out = path.join(os.homedir(), out.slice(1))
  out = out.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, k) => process.env[k] ?? m)
  return path.resolve(out)
}

function walkFiles(root, limit) {
  const files = []
  const visited = new Set()

  const visit = (dir) => {
    if (files.length >= limit) return
    let real
    try {
      real = fs.realpathSync(dir)
    } catch {
      return
    }
    if (visited.has(real)) return
    visited.add(real)

    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (files.length >= limit) return
      if (SKIP_DIRS.has(e.name)) continue
      if (e.isSymbolicLink()) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) visit(full)
      else if (e.isFile()) files.push(full)
    }
  }

  visit(root)
  return files
}

function looksBinary(file, ext) {
  if (BINARY_EXT.has(ext)) return true
  try {
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(512)
    const n = fs.readSync(fd, buf, 0, 512, 0)
    fs.closeSync(fd)
    for (let i = 0; i < n; i++) if (buf[i] === 0) return true
    return false
  } catch {
    return true
  }
}

function readText(file, maxBytes = MAX_TEXT_BYTES) {
  try {
    const size = fs.statSync(file).size
    if (size > maxBytes) return null
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function rel(root, file) {
  return path.relative(root, file).split(path.sep).join('/')
}

function snippet(text, index, matchLength) {
  const from = Math.max(0, index - 20)
  const to = Math.min(text.length, index + matchLength + 20)
  return text.slice(from, to).replace(/\s+/g, ' ').trim()
}

function scanSecrets(root, files) {
  const hits = []
  for (const file of files) {
    if (looksBinary(file, path.extname(file).toLowerCase())) continue
    const text = readText(file)
    if (text === null) continue
    for (const [label, pattern] of SECRET_PATTERNS) {
      pattern.lastIndex = 0
      let m
      while ((m = pattern.exec(text)) !== null) {
        const line = text.slice(0, m.index).split('\n').length
        hits.push({ kind: label, file: rel(root, file), line, sample: snippet(text, m.index, m[0].length) })
        if (hits.length > 500) return hits
      }
    }
  }
  return hits
}

function scanLeaks(root, files, maxFindings) {
  const hits = []
  for (const file of files) {
    if (looksBinary(file, path.extname(file).toLowerCase())) continue
    const text = readText(file)
    if (text === null) continue
    for (const [label, pattern] of LEAK_PATTERNS) {
      pattern.lastIndex = 0
      let m
      while ((m = pattern.exec(text)) !== null) {
        // 占位符和示例写法不算泄漏
        const value = m[0]
        if (/<[^>]+>|%USERPROFILE%|\$HOME|\{user\}|\{name\}|%s|%d|\.\.\./.test(value)) continue
        if (/[A-Z]:\\(?:Windows|Program Files)/i.test(value)) continue
        // 文档里常见的示例路径，不是泄漏
        if (/[A-Z]:[\\/](?:Users[\\/])?(?:someone|username|user|example|demo|sample|your[-_]?name|work|projects|path)\b/i.test(value)) continue
        const line = text.slice(0, m.index).split('\n').length
        hits.push({ kind: label, file: rel(root, file), line, sample: snippet(text, m.index, m[0].length) })
        if (hits.length >= maxFindings) return hits
      }
    }
  }
  // 同一条内容可能同时命中多条规则，按 file:line 去重
  const seen = new Set()
  return hits.filter((h) => {
    const key = `${h.file}:${h.line}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function checkEssentials(root) {
  const checks = [
    ['README', ['README.md', 'README.MD', 'readme.md', 'README.rst', 'README.txt']],
    ['LICENSE', ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING']],
    ['.gitignore', ['.gitignore']],
  ]
  const out = []
  for (const [label, names] of checks) {
    const found = names.some((n) => fs.existsSync(path.join(root, n)))
    out.push({ label, found })
  }
  return out
}

function buildReport(root, files, config) {
  const maxFindings = config.maxFindings ?? 40
  const largeLimit = (config.largeFileMB ?? 5) * 1024 * 1024

  const secrets = scanSecrets(root, files)
  const leaks = scanLeaks(root, files, maxFindings)
  const essentials = checkEssentials(root)

  const large = []
  for (const f of files) {
    try {
      const st = fs.statSync(f)
      if (st.size >= largeLimit) large.push({ file: rel(root, f), mb: +(st.size / 1048576).toFixed(1) })
    } catch {
      /* ignore */
    }
  }
  large.sort((a, b) => b.mb - a.mb)

  const missing = essentials.filter((e) => !e.found).map((e) => e.label)
  const verdict = secrets.length > 0 ? 'BLOCK' : missing.length >= 2 ? 'NEEDS-WORK' : 'OK'

  const lines = []
  lines.push(`repo_audit ${root}`)
  lines.push(`${files.length} files scanned · verdict: ${verdict}`)
  lines.push('')

  lines.push(`## credentials (${secrets.length})`)
  if (secrets.length === 0) lines.push('- none matched')
  else for (const h of secrets.slice(0, maxFindings)) lines.push(`- ${h.kind}  ${h.file}:${h.line}\n    ${h.sample}`)
  lines.push('')

  lines.push(`## local paths in publishable text (${leaks.length})`)
  if (leaks.length === 0) lines.push('- none')
  else for (const h of leaks.slice(0, maxFindings)) lines.push(`- ${h.file}:${h.line}  ${h.sample}`)
  lines.push('')

  lines.push(`## docs (${missing.length ? 'missing ' + missing.join(', ') : 'complete'})`)
  for (const e of essentials) lines.push(`- ${e.label}: ${e.found ? 'yes' : 'NO'}`)
  lines.push('')

  lines.push(`## large files (${large.length}, >= ${config.largeFileMB ?? 5} MB)`)
  if (large.length === 0) lines.push('- none')
  else for (const l of large.slice(0, maxFindings)) lines.push(`- ${l.file}  ${l.mb} MB`)
  lines.push('')

  if (verdict === 'BLOCK') {
    lines.push('> BLOCK: 命中凭据特征。这些文件在删除或改为占位符之前不要公开。')
    lines.push('> 命中不等于泄漏——逐条看 sample，确认是真凭据还是示例/正则。')
  } else if (missing.length >= 2) {
    lines.push('> 缺少 README / LICENSE / .gitignore 中的至少两项，公开前补上。')
  }

  return lines.join('\n')
}

function registerAudit(ctx, config) {
  ctx.tools.register(
    defineTool({
      name: 'repo_audit',
      description:
        'Audit a directory for the things that should block a public release: credential-shaped strings, ' +
        'local absolute paths inside publishable text, missing README/LICENSE/.gitignore, and oversized ' +
        'files. Returns a verdict plus line-accurate findings so each hit can be checked by hand. ' +
        'Use before pushing a project to a public remote, not for ordinary local changes.',
      parameters: {
        path: { type: 'string', required: true, description: 'Directory to audit (absolute, or ~ / $ENV expanded).' },
        largeFileMB: { type: 'number', description: 'Overrides the configured large-file threshold.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const root = expand(String(args.path ?? ''))
        if (!root) return 'ERROR: path is required.'
        let stat
        try {
          stat = fs.statSync(root)
        } catch {
          return `ERROR: path does not exist: ${root}`
        }
        if (!stat.isDirectory()) return `ERROR: not a directory: ${root}`

        const files = walkFiles(root, MAX_FILES)
        const effective = { ...config, ...(args.largeFileMB ? { largeFileMB: args.largeFileMB } : {}) }
        return buildReport(root, files, effective)
      },
    }),
  )
}

function registerSecretScan(ctx) {
  ctx.tools.register(
    defineTool({
      name: 'secret_scan',
      description:
        'Fast credential-shaped-string scan over a directory, returned as JSON. Reports the pattern kind, ' +
        'file, line and a short sample so every hit stays verifiable. Suitable for CI gates: treat a ' +
        'non-empty result as "look at these before publishing".',
      parameters: {
        path: { type: 'string', required: true, description: 'Directory to scan.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const root = expand(String(args.path ?? ''))
        try {
          if (!fs.statSync(root).isDirectory()) return JSON.stringify({ error: 'not a directory', path: root })
        } catch {
          return JSON.stringify({ error: 'path does not exist', path: root })
        }
        const files = walkFiles(root, MAX_FILES)
        const hits = scanSecrets(root, files)
        return JSON.stringify({ path: root, filesScanned: files.length, findings: hits.length, hits }, null, 2)
      },
    }),
  )
}

export function apply(ctx, config) {
  registerAudit(ctx, config)
  registerSecretScan(ctx)
}
