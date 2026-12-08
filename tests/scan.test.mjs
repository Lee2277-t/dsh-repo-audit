// 行为测试：扫描规则、判定、命令行门禁与 JSON 输出。
//
// 跑法：
//   node --test tests/            （整个套件）
//   node tests/scan.test.mjs      （只跑这个文件）
//
// 全部夹具都用 node:fs 写在系统临时目录里，跑完删掉；不联网、不依赖 DSH 运行时，
// 也不需要 npm install。断言的是真实产出的报告文本、退出码和 JSON 字段。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'

import {
  SECRET_PATTERNS,
  auditDirectory,
  buildReport,
  scanLeaks,
  scanSecrets,
  secretScanData,
  walkFiles,
} from '../lib/scan.js'
import { createAuditTool, createSecretScanTool } from '../lib/tools.js'

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const cli = path.join(repoRoot, 'examples', 'ci-audit.mjs')

// ---------------------------------------------------------------- 夹具工具

const created = []
function tmpRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-audit-fixture-'))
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

function secretsOf(root) {
  return scanSecrets(root, walkFiles(root))
}
function leaksOf(root) {
  return scanLeaks(root, walkFiles(root), 40)
}
function runCli(args, cwd = repoRoot) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })
}
function cliJson(args) {
  const res = runCli(args)
  return { res, json: JSON.parse(res.stdout) }
}

const CLEAN = {
  'README.md': '# demo\n\n一个干净的小项目。\n',
  LICENSE: 'MIT\n',
  '.gitignore': 'node_modules/\n',
  'src/index.js': "export const add = (a, b) => a + b\n",
  'docs/setup.md': '把目录传给 repo_audit 即可。\n',
}

const DIRTY = {
  'README.md': '# demo\n',
  LICENSE: 'MIT\n',
  '.gitignore': 'node_modules/\n',
  '.env': ['# local only', 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE', 'AWS_REGION=cn-north-1'].join('\n'),
  'certs/server.key': ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA...', '-----END RSA PRIVATE KEY-----'].join('\n'),
  'docs/setup.md': ['# 本机设置', '', '我在 C:\\Users\\王小明\\Desktop\\work 下跑过。'].join('\n'),
}

// ---------------------------------------------------------------- 判定

describe('判定（verdict）', () => {
  test('干净仓库：OK，且四节都是 0 / complete', () => {
    const root = tmpRepo(CLEAN)
    const report = auditDirectory(root).text

    assert.match(report, /verdict: OK/)
    assert.match(report, /## credentials \(0\)\n- none matched/)
    assert.match(report, /## local paths in publishable text \(0\)\n- none/)
    assert.match(report, /## docs \(complete\)/)
    assert.match(report, /- README: yes\n- LICENSE: yes\n- \.gitignore: yes/)
    assert.match(report, /## large files \(0, >= 5 MB\)\n- none/)
    assert.equal(auditDirectory(root).verdict, 'OK')
  })

  test('命中凭据：BLOCK，报告里带文件:行号与原文片段', () => {
    const root = tmpRepo(DIRTY)
    const { text, verdict } = auditDirectory(root)

    assert.equal(verdict, 'BLOCK')
    assert.match(text, /## credentials \(2\)/)
    assert.match(text, /- AWS access key {2}\.env:2\n {4}\S* AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE/)
    assert.match(text, /- Private key block {2}certs\/server\.key:1/)
  })

  test('文档缺两项以上：NEEDS-WORK；只缺一项仍是 OK', () => {
    const bare = tmpRepo({ 'src/index.js': 'export const a = 1\n' })
    assert.equal(auditDirectory(bare).verdict, 'NEEDS-WORK')
    assert.match(auditDirectory(bare).text, /## docs \(missing README, LICENSE, \.gitignore\)/)

    const onlyLicenseMissing = tmpRepo({ 'README.md': '# x\n', '.gitignore': 'node_modules/\n' })
    assert.equal(auditDirectory(onlyLicenseMissing).verdict, 'OK')
    assert.match(auditDirectory(onlyLicenseMissing).text, /## docs \(missing LICENSE\)/)
  })

  test('大文件阈值可用参数覆盖', () => {
    const root = tmpRepo({ ...CLEAN, 'assets/demo.bin': 'x'.repeat(120 * 1024) })
    const strict = auditDirectory(root, { largeFileMB: 0.05 })
    assert.match(strict.text, /## large files \(1, >= 0\.05 MB\)\n- assets\/demo\.bin {2}0\.1 MB/)
    assert.equal(auditDirectory(root).verdict, 'OK')
  })

  test('node_modules / 二进制扩展名不参与扫描', () => {
    const root = tmpRepo({
      ...CLEAN,
      'node_modules/left-pad/index.js': 'const key = "AKIAIOSFODNN7EXAMPLE"\n',
      'assets/logo.png': 'AKIAIOSFODNN7EXAMPLE',
    })
    assert.deepEqual(secretsOf(root), [])
    assert.deepEqual(leaksOf(root), [])
  })
})

// ---------------------------------------------------------------- 本机路径

describe('本机路径线索', () => {
  test('中文用户名单独归类：C:\\Users\\王小明\\...', () => {
    const root = tmpRepo({ 'README.md': '在 C:\\Users\\王小明\\Desktop\\work 下跑过。\n' })
    const hits = leaksOf(root)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].kind, '中文用户目录')
    assert.equal(hits[0].line, 1)
    assert.match(hits[0].sample, /C:\\Users\\王小明/)
  })

  test('中文脱敏写法不误报：用户名 / *** / xxx / 张三 / %USERPROFILE%', () => {
    const root = tmpRepo({
      'docs/a.md': '路径 C:\\Users\\用户名\\Desktop 只是占位。\n',
      'docs/b.md': '路径 C:\\Users\\***\\AppData 只是占位。\n',
      'docs/c.md': '路径 C:\\Users\\xxx\\Desktop 只是占位。\n',
      'docs/d.md': '路径 C:\\Users\\张三\\Desktop 只是占位。\n',
      'docs/e.md': '路径 %USERPROFILE%\\Desktop 是环境变量。\n',
    })
    assert.deepEqual(leaksOf(root), [])
  })

  test('文档示例与系统目录不误报：someone / Windows / Program Files', () => {
    const root = tmpRepo({
      'docs/a.md': '示例：C:/Users/someone/project 和 C:\\Users\\username\\project\n',
      'docs/b.md': '字体：C:/Windows/Fonts/simhei.ttf\n',
      'docs/c.md': '安装到 C:\\Program Files\\demo\n',
    })
    assert.deepEqual(leaksOf(root), [])
  })

  test('中文项目目录仍按盘符路径报告', () => {
    const root = tmpRepo({ 'README.md': '本机目录 D:\\开发\\my-app 下运行。\n' })
    const hits = leaksOf(root)
    assert.equal(hits.length, 1)
    assert.equal(hits[0].kind, '盘符绝对路径（反斜杠）')
  })

  test('同一行命中多条规则时只报一条（按 file:line 去重）', () => {
    const root = tmpRepo({ 'README.md': '见 C:\\Users\\王小明\\Desktop\\work 这一行。\n' })
    assert.equal(leaksOf(root).length, 1)
  })
})

// ---------------------------------------------------------------- 凭据规则

describe('凭据规则', () => {
  const cases = [
    ['GitHub token', 'const token = "ghp_' + 'a'.repeat(36) + '"\n'],
    ['GitHub token', 'const token = "ghs_' + 'B'.repeat(36) + '"\n'],
    ['GitHub fine-grained PAT', 'const t = "github_pat_11ABCDEFG0_' + 'x'.repeat(30) + '"\n'],
    ['Slack token', 'const t = "xoxb-' + '1234567890-abcdefghij"\n'],
    ['Slack token', 'const t = "xoxp-' + '9876543210-zyxwvutsrq"\n'],
    ['Slack app-level token', 'const t = "xapp-1-' + 'A1B2C3D4E5F6G7H8I9J0"\n'],
    ['Private key block', '-----BEGIN DSA PRIVATE KEY-----\n'],
    ['Private key block', '-----BEGIN ENCRYPTED PRIVATE KEY-----\n'],
    ['Private key block', '-----BEGIN OPENSSH PRIVATE KEY-----\n'],
    ['Private key block', '-----BEGIN PGP PRIVATE KEY BLOCK-----\n'],
    ['Stripe secret key', 'const k = "sk_live_' + 'a1B2c3D4e5F6g7H8i9J0"\n'],
    ['AWS access key', 'AKIAIOSFODNN7EXAMPLE\n'],
  ]
  for (const [kind, body] of cases) {
    test(`${kind} 命中：${body.trim().slice(0, 46)}`, () => {
      const root = tmpRepo({ 'src/config.js': body })
      const hits = secretsOf(root)
      assert.equal(hits.length, 1, JSON.stringify(hits))
      assert.equal(hits[0].kind, kind)
      assert.equal(hits[0].file, 'src/config.js')
      assert.equal(hits[0].line, 1)
      assert.ok(hits[0].sample.length <= 200)
    })
  }

  test('公开密钥头、短令牌、占位符不误报', () => {
    const root = tmpRepo({
      'docs/a.md': '-----BEGIN PUBLIC KEY-----\n-----BEGIN CERTIFICATE-----\n',
      'docs/b.md': '短令牌：ghp_abc123 / xoxb-1 / github_pat_short\n',
      'docs/c.md': '占位：AKIA___16_CHARS__ / sk-xxxxxxxx\n',
      'src/regex.js': "const aws = /\\bAKIA[0-9A-Z]{16}\\b/g\n",
    })
    assert.deepEqual(secretsOf(root), [])
  })

  test('规则标签不重复，便于按 kind 分组', () => {
    const labels = SECRET_PATTERNS.map(([label]) => label)
    assert.equal(new Set(labels).size, labels.length)
  })
})

// ---------------------------------------------------------------- 命令行门禁

describe('examples/ci-audit.mjs：退出码与输出', () => {
  test('--fail-on block：命中凭据退出码 1', () => {
    const root = tmpRepo(DIRTY)
    const res = runCli([root, '--fail-on', 'block'])
    assert.equal(res.status, 1, res.stderr)
    assert.match(res.stdout, /verdict: BLOCK/)
    assert.match(res.stdout, /## secret_scan \(JSON, suitable for a CI gate\)/)
  })

  test('--fail-on never：同样输入也退出 0，但仍然打印报告', () => {
    const root = tmpRepo(DIRTY)
    const res = runCli([root, '--fail-on', 'never'])
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /verdict: BLOCK/)
  })

  test('--fail-on block：干净仓库退出 0', () => {
    const res = runCli([tmpRepo(CLEAN), '--fail-on', 'block'])
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /verdict: OK/)
  })

  test('--fail-on needs-work：文档缺失退出 1，而 block 不拦', () => {
    const root = tmpRepo({ 'src/a.js': 'export const a = 1\n' })
    assert.equal(runCli([root, '--fail-on', 'needs-work']).status, 1)
    assert.equal(runCli([root, '--fail-on', 'block']).status, 0)
  })

  test('--fail-on 取值非法：退出码 2 并提示可选值', () => {
    const res = runCli([tmpRepo(CLEAN), '--fail-on', 'sometimes'])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /--fail-on must be block, needs-work or never/)
  })

  test('路径不存在：退出码 2，不抛栈', () => {
    const res = runCli([path.join(os.tmpdir(), 'repo-audit-does-not-exist-' + Date.now())])
    assert.equal(res.status, 2)
    assert.match(res.stderr, /path does not exist/)
  })
})

describe('examples/ci-audit.mjs --json：可解析且字段齐全', () => {
  test('字段：target / verdict / credentialHits / filesScanned / secrets.hits[]', () => {
    const root = tmpRepo(DIRTY)
    const { res, json } = cliJson([root, '--json'])

    assert.equal(res.status, 1)
    assert.equal(json.target, path.resolve(root))
    assert.equal(json.verdict, 'BLOCK')
    assert.equal(json.credentialHits, 2)
    assert.equal(typeof json.filesScanned, 'number')
    assert.ok(json.filesScanned >= 6)
    assert.equal(json.secrets.findings, 2)
    assert.equal(json.secrets.filesScanned, json.filesScanned)
    assert.equal(json.secrets.hits.length, 2)
    for (const hit of json.secrets.hits) {
      assert.deepEqual(Object.keys(hit).sort(), ['file', 'kind', 'line', 'sample'])
      assert.equal(typeof hit.kind, 'string')
      assert.equal(typeof hit.file, 'string')
      assert.equal(typeof hit.line, 'number')
      assert.equal(typeof hit.sample, 'string')
    }
    assert.deepEqual(
      json.secrets.hits.map((h) => h.kind).sort(),
      ['AWS access key', 'Private key block'],
    )
  })

  test('干净仓库的 JSON 仍然有完整字段（findings: 0）', () => {
    const { res, json } = cliJson([tmpRepo(CLEAN), '--json', '--fail-on', 'never'])
    assert.equal(res.status, 0)
    assert.equal(json.verdict, 'OK')
    assert.equal(json.credentialHits, 0)
    assert.deepEqual(json.secrets.hits, [])
  })
})

// ---------------------------------------------------------------- 工具定义

describe('工具定义（index.js 用它们注册 repo_audit / secret_scan）', () => {
  test('repo_audit：必填 path，执行后返回报告文本', async () => {
    const tool = createAuditTool({ largeFileMB: 5, maxFindings: 40 })
    assert.equal(tool.name, 'repo_audit')
    assert.equal(tool.parameters.path.required, true)
    assert.ok(tool.description.includes('credential-shaped strings'))

    const text = await tool.execute({ path: tmpRepo(CLEAN) })
    assert.match(text, /verdict: OK/)
    assert.match(text, /files scanned/)
  })

  test('repo_audit：largeFileMB 参数覆盖配置', async () => {
    const tool = createAuditTool({ largeFileMB: 5 })
    const root = tmpRepo({ ...CLEAN, 'assets/demo.bin': 'x'.repeat(120 * 1024) })
    const text = await tool.execute({ path: root, largeFileMB: 0.05 })
    assert.match(text, /## large files \(1, >= 0\.05 MB\)/)
  })

  test('repo_audit：路径不存在时返回可读错误', async () => {
    const tool = createAuditTool({})
    const text = await tool.execute({ path: path.join(os.tmpdir(), 'nope-' + Date.now()) })
    assert.match(text, /^ERROR: path does not exist: /)
    assert.match(await tool.execute({ path: '' }), /^ERROR: path is required\./)
  })

  test('secret_scan：返回 JSON，字段与 CLI 一致', async () => {
    const tool = createSecretScanTool()
    assert.equal(tool.name, 'secret_scan')
    const root = tmpRepo(DIRTY)
    const data = JSON.parse(await tool.execute({ path: root }))
    assert.equal(data.findings, 2)
    assert.equal(data.filesScanned, secretScanData(root).filesScanned)
    assert.equal(data.hits[0].kind, 'AWS access key')
  })

  test('secret_scan：路径不存在时返回 JSON 错误对象', async () => {
    const tool = createSecretScanTool()
    const data = JSON.parse(await tool.execute({ path: path.join(os.tmpdir(), 'nope-' + Date.now()) }))
    assert.match(data.error, /path does not exist/)
  })

  test('render 把文本包成单个 text 块', async () => {
    const tool = createAuditTool({})
    const text = await tool.execute({ path: tmpRepo(CLEAN) })
    assert.deepEqual(tool.output.render({}, text), [{ type: 'text', text }])
  })
})

// ---------------------------------------------------------------- 报告一致性

describe('报告与结构化结果一致', () => {
  test('buildReport 的计数与 scanSecrets / scanLeaks 一致', () => {
    const root = tmpRepo(DIRTY)
    const files = walkFiles(root)
    const secrets = scanSecrets(root, files)
    const leaks = scanLeaks(root, files, 40)
    const report = buildReport(root, files, {})

    assert.match(report, new RegExp(`## credentials \\(${secrets.length}\\)`))
    assert.match(report, new RegExp(`## local paths in publishable text \\(${leaks.length}\\)`))
    for (const hit of [...secrets, ...leaks]) {
      assert.match(report, new RegExp(`${hit.file.replace(/[.\\/]/g, '\\$&')}:${hit.line}`))
    }
  })
})
