// dsh-repo-audit 的扫描引擎。
//
// 这里没有 DSH 运行时依赖：插件（index.js）和命令行示例（examples/ci-audit.mjs）
// 共用同一份实现，测试（tests/scan.test.mjs）直接调这里的函数。
// 规则表、判定逻辑、报告格式都只有这一处定义。

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MAX_FILES = 20000
export const MAX_TEXT_BYTES = 512 * 1024

// 常见的、可以在文本里出现的凭据特征。宁可多报，也不要漏报。
export const SECRET_PATTERNS = [
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g],
  ['GitHub fine-grained PAT', /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g],
  ['OpenAI-style key', /\bsk-[A-Za-z0-9_-]{20,}\b/g],
  ['Stripe secret key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Slack token', /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g],
  ['Slack app-level token', /\bxapp-[0-9]-[A-Za-z0-9-]{20,}/g],
  // RSA / EC / DSA / OPENSSH / PGP / ENCRYPTED 都算；PUBLIC KEY 不算
  ['Private key block', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g],
  ['Bearer token literal', /Bearer\s+[A-Za-z0-9._-]{30,}/g],
  ['WeChat mini program secret', /\b[0-9a-f]{32}\b(?=[^\n]{0,40}(?:secret|appsecret))/gi],
]

// 中文文档里常见的「脱敏写法」：用户名位置写的是占位词，不是真名。
const REDACTED_NAME_RE = /用户名|我的用户名|你的用户名|某某|张三|李四|王五|x{3,}|X{3,}|\*{3,}/

// 常见的「本机路径泄漏」：真实用户名或项目目录出现在要公开的文件里。
// 顺序有意义：更具体的规则放前面，同一行命中时按 file:line 去重后保留前一条的标签。
export const LEAK_PATTERNS = [
  // 中文用户名单独归类：C:\Users\王小明\... —— 与 C:\Users\someone 区分开
  ['中文用户目录', /[A-Za-z]:[\\/]Users[\\/]([^\\/\s"']*[\u4e00-\u9fa5][^\\/\s"']*)/g],
  ['Windows 用户目录', /[Cc]:[\\/]Users[\\/]([^\\/\s"']+)/g],
  ['Unix 用户目录', /\/home\/([^/\s"']+)/g],
  ['盘符绝对路径（反斜杠）', /(?<![<\w$])[A-Z]:\\(?:[^\s"'<>|]{2,})/g],
  ['盘符绝对路径（正斜杠）', /(?<![<\w$:])[A-Z]:\/(?:[^\s"'<>|]{3,})/g],
]

export const SKIP_DIRS = new Set([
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

export function expandPath(p) {
  let out = String(p ?? '')
  if (out.startsWith('~')) out = path.join(os.homedir(), out.slice(1))
  out = out.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (m, k) => process.env[k] ?? m)
  return path.resolve(out)
}

export function walkFiles(root, limit = MAX_FILES) {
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

export function looksBinary(file, ext) {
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

export function readText(file, maxBytes = MAX_TEXT_BYTES) {
  try {
    const size = fs.statSync(file).size
    if (size > maxBytes) return null
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

export function rel(root, file) {
  return path.relative(root, file).split(path.sep).join('/')
}

export function snippet(text, index, matchLength) {
  const from = Math.max(0, index - 20)
  const to = Math.min(text.length, index + matchLength + 20)
  return text.slice(from, to).replace(/\s+/g, ' ').trim()
}

export function redactValue(value) {
  const s = String(value ?? '')
  if (s.length <= 8) return '*'.repeat(Math.max(4, s.length))
  return `${s.slice(0, 4)}***${s.slice(-2)}`
}

export function redactSample(text, matched) {
  if (!matched) return text
  return String(text ?? '').split(matched).join(redactValue(matched))
}

export function fingerprintSecret(hit) {
  const basis = `${hit.kind}|${hit.file}|${hit.line}|${hit.sample}`
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 16)
}

export function filterBaseline(hits, baselineFingerprints) {
  if (!baselineFingerprints || baselineFingerprints.size === 0) {
    return { active: hits, suppressed: 0 }
  }
  const active = []
  let suppressed = 0
  for (const hit of hits) {
    const fp = hit.fingerprint ?? fingerprintSecret(hit)
    if (baselineFingerprints.has(fp)) suppressed++
    else active.push(hit)
  }
  return { active, suppressed }
}

export function buildSarif({ secrets = [], leaks = [], toolVersion = '0.1.0' } = {}) {
  const ruleMap = new Map()
  const ensureRule = (id, name, level, description) => {
    if (!ruleMap.has(id)) {
      ruleMap.set(id, {
        id,
        name,
        shortDescription: { text: description },
        defaultConfiguration: { level },
      })
    }
    return id
  }
  const slug = (prefix, kind) => `${prefix}/${String(kind).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '') || 'finding'}`
  const results = []
  for (const h of secrets) {
    const ruleId = ensureRule(slug('secret', h.kind), h.kind, 'error', `Potential credential leak: ${h.kind}`)
    results.push({
      ruleId,
      level: 'error',
      message: { text: `${h.kind}: ${h.sample}` },
      partialFingerprints: { 'dsh-repo-audit/v1': h.fingerprint ?? fingerprintSecret(h) },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: h.file },
          region: { startLine: Math.max(1, h.line || 1) },
        },
      }],
    })
  }
  for (const h of leaks) {
    const ruleId = ensureRule(slug('path-leak', h.kind), h.kind, 'warning', `Local path in publishable text: ${h.kind}`)
    results.push({
      ruleId,
      level: 'warning',
      message: { text: `${h.kind}: ${h.sample}` },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: h.file },
          region: { startLine: Math.max(1, h.line || 1) },
        },
      }],
    })
  }
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'dsh-repo-audit',
          version: toolVersion,
          informationUri: 'https://github.com/Lee2277-t/dsh-repo-audit',
          rules: [...ruleMap.values()],
        },
      },
      results,
    }],
  }
}

export function shannonEntropy(str) {
  const s = String(str ?? '')
  if (!s.length) return 0
  const freq = new Map()
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1)
  let h = 0
  for (const count of freq.values()) {
    const p = count / s.length
    h -= p * Math.log2(p)
  }
  return h
}

const ENTROPY_TOKEN_RE = /(?:['"`=:]\s*)([A-Za-z0-9+/_-]{24,120})(?=['"`\s,;)\]}]|$)/g
const IGNORE_ENTROPY_FILES = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|Cargo\.lock|poetry\.lock)$/i

function isLikelyBenignHighEntropy(token) {
  // Pure hex digests (SHA-256 / MD5), UUIDs, URLs, file paths, camel/snake identifiers
  if (/^[0-9a-f]{32,128}$/i.test(token)) return true
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) return true
  if (/^(?:https?|sha256|sha512|integrity|data)/i.test(token)) return true
  if (token.includes('/') && token.split('/').length >= 3) return true
  if (/^[a-z_]+$/.test(token) || /^[A-Z_]+$/.test(token)) return true
  return false
}

export function scanHighEntropy(root, files, options = {}) {
  const threshold = Number.isFinite(options.threshold) ? options.threshold : 4.5
  const redact = Boolean(options.redact)
  const hits = []
  for (const file of files) {
    const rpath = rel(root, file)
    if (IGNORE_ENTROPY_FILES.test(rpath)) continue
    if (looksBinary(file, path.extname(file).toLowerCase())) continue
    const text = readText(file)
    if (text === null) continue
    ENTROPY_TOKEN_RE.lastIndex = 0
    let m
    while ((m = ENTROPY_TOKEN_RE.exec(text)) !== null) {
      const token = m[1]
      if (isLikelyBenignHighEntropy(token)) continue
      const entropy = shannonEntropy(token)
      if (entropy < threshold) continue
      const line = text.slice(0, m.index).split('\n').length
      const rawSample = snippet(text, m.index + m[0].indexOf(token), token.length)
      const sample = redact ? redactSample(rawSample, token) : rawSample
      hits.push({
        kind: 'High-entropy string',
        file: rpath,
        line,
        entropy: +entropy.toFixed(2),
        sample,
      })
      if (hits.length >= 200) return hits
    }
  }
  return hits
}

function auditGlobToRe(pattern) {
  const esc = String(pattern ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\0')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\0/g, '.*')
  return esc ? new RegExp(`^${esc}$`) : null
}

export function loadAuditConfig(root, configPath) {
  const target = configPath ? path.resolve(configPath) : path.join(root, '.repo-audit.json')
  if (!fs.existsSync(target)) return { ignorePaths: [], ignoreKinds: [], extraPatterns: [], loadedFrom: null }
  const parsed = JSON.parse(fs.readFileSync(target, 'utf8'))
  const ignorePaths = Array.isArray(parsed.ignorePaths) ? parsed.ignorePaths.map(String) : []
  const ignoreKinds = Array.isArray(parsed.ignoreKinds) ? parsed.ignoreKinds.map(String) : []
  const extraPatterns = []
  if (Array.isArray(parsed.extraSecretPatterns)) {
    for (const item of parsed.extraSecretPatterns) {
      if (!item || typeof item.name !== 'string' || typeof item.pattern !== 'string') continue
      const flags = typeof item.flags === 'string' && item.flags.includes('g') ? item.flags : `${item.flags ?? ''}g`
      // Validate regex compiles cleanly before use
      extraPatterns.push([item.name, new RegExp(item.pattern, flags)])
    }
  }
  return { ignorePaths, ignoreKinds, extraPatterns, loadedFrom: target }
}

export function filterIgnoredFiles(root, files, ignorePaths = []) {
  if (!ignorePaths.length) return files
  const matchers = ignorePaths.map((raw) => {
    const clean = String(raw).trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    return { prefix: clean.includes('*') || clean.includes('?') ? null : clean, re: auditGlobToRe(clean) }
  }).filter((m) => m.re)
  return files.filter((f) => {
    const r = rel(root, f)
    return !matchers.some((m) => (m.prefix && (r === m.prefix || r.startsWith(m.prefix + '/'))) || m.re.test(r))
  })
}

export function scanSecrets(root, files, options = {}) {
  const redact = Boolean(options.redact)
  const patterns = options.extraPatterns?.length ? [...SECRET_PATTERNS, ...options.extraPatterns] : SECRET_PATTERNS
  const ignoreKinds = options.ignoreKinds?.length ? new Set(options.ignoreKinds) : null
  const hits = []
  for (const file of files) {
    if (looksBinary(file, path.extname(file).toLowerCase())) continue
    const text = readText(file)
    if (text === null) continue
    for (const [label, pattern] of patterns) {
      if (ignoreKinds && ignoreKinds.has(label)) continue
      pattern.lastIndex = 0
      let m
      while ((m = pattern.exec(text)) !== null) {
        const line = text.slice(0, m.index).split('\n').length
        const rawSample = snippet(text, m.index, m[0].length)
        const sample = redact ? redactSample(rawSample, m[0]) : rawSample
        const entry = { kind: label, file: rel(root, file), line, sample }
        if (options.fingerprint) entry.fingerprint = fingerprintSecret({ ...entry, sample: redactSample(rawSample, m[0]) })
        hits.push(entry)
        if (hits.length > 500) return hits
      }
    }
  }
  return hits
}

export function scanLeaks(root, files, maxFindings = 40) {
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
        if (REDACTED_NAME_RE.test(value)) continue
        // 系统目录不是「个人路径」：正斜杠写法也要排除（C:/Windows/Fonts/...）。
        // 盘符规则在空格处截断，C:\Program Files 只会命中到 C:\Program，所以 Program 也算。
        if (/[A-Z]:[\\/](?:Windows|Program(?: Files|Data)?)/i.test(value)) continue
        // 文档里常见的示例路径，不是泄漏
        if (/[A-Z]:[\\/](?:Users[\\/])?(?:someone|username|user|example|demo|sample|your[-_]?name|work|projects|path)\b/i.test(value)) continue
        const line = text.slice(0, m.index).split('\n').length
        hits.push({ kind: label, file: rel(root, file), line, sample: snippet(text, m.index, m[0].length) })
        if (hits.length >= maxFindings) return dedupeByLine(hits)
      }
    }
  }
  return dedupeByLine(hits)
}

// 同一条内容可能同时命中多条规则，按 file:line 去重（保留前一条，也就是更具体的规则）
function dedupeByLine(hits) {
  const seen = new Set()
  return hits.filter((h) => {
    const key = `${h.file}:${h.line}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function checkEssentials(root) {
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

export function buildReport(root, files, config = {}) {
  const maxFindings = config.maxFindings ?? 40
  const largeLimit = (config.largeFileMB ?? 5) * 1024 * 1024

  const secrets = scanSecrets(root, files, { redact: Boolean(config.redact) })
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
  else for (const h of leaks.slice(0, maxFindings)) lines.push(`- ${h.file}:${h.line}  ${h.kind}  ${h.sample}`)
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

// index.js 的 repo_audit 工具与 examples/ci-audit.mjs 都走这里，保证两边输出一致。
export function auditDirectory(root, config = {}) {
  const files = walkFiles(root, MAX_FILES)
  const text = buildReport(root, files, config)
  const verdict = /verdict: ([A-Z-]+)/.exec(text)?.[1] ?? 'UNKNOWN'
  return { text, verdict, filesScanned: files.length }
}

// index.js 的 secret_scan 工具：JSON 字符串。
export function secretScanJson(root) {
  const files = walkFiles(root, MAX_FILES)
  const hits = scanSecrets(root, files)
  return JSON.stringify({ path: root, filesScanned: files.length, findings: hits.length, hits }, null, 2)
}

export function secretScanData(root) {
  const files = walkFiles(root, MAX_FILES)
  const hits = scanSecrets(root, files)
  return { path: root, filesScanned: files.length, findings: hits.length, hits }
}

// 校验一个路径是不是可扫描的目录，返回 { error } 或 { root }。
export function resolveAuditRoot(raw) {
  const root = expandPath(raw)
  if (!String(raw ?? '').trim()) return { error: 'ERROR: path is required.' }
  let stat
  try {
    stat = fs.statSync(root)
  } catch {
    return { error: `ERROR: path does not exist: ${root}` }
  }
  if (!stat.isDirectory()) return { error: `ERROR: not a directory: ${root}` }
  return { root }
}
