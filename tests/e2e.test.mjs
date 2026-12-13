// 端到端：在独立 node 子进程里 import 插件入口（index.js），用假 ctx 调 apply(ctx)，
// 再逐个调用注册出来的 tool.execute，检查返回结构与错误输入。
//
// 为什么放在子进程里：index.js 顶部 import 了 @deepseek-ai/dsh-tools（host 提供的
// optional peer）。干净 clone / CI 里没有这个包，直接 import 会 ERR_MODULE_NOT_FOUND；
// 子进程用 node:module 的 registerHooks 只给这一个 host 模块补最小桩
// （defineTool 原样返回定义），不安装任何依赖，也不改插件源码。
// @deepseek-ai/schemastery 是真实依赖（node_modules 里有），能解析到就用真实实现，
// 解析不到（没跑过 npm install）同样退化为最小桩，并在结果的 stubbed 字段里注明。
//
// 断言的都是行为与结构：注册了几个工具、参数/输出契约、报告里的 verdict 与计数、
// JSON 字段、错误输入是否抛异常。不锁具体提示文案。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

// ---------------------------------------------------------------- 夹具

const CLEAN_FILES = {
  'README.md': '# demo\n\n一个干净的小项目。\n',
  LICENSE: 'MIT\n',
  '.gitignore': 'node_modules/\n',
  'src/index.js': 'export const add = (a, b) => a + b\n',
  'docs/setup.md': '把目录传给 repo_audit 即可。\n',
}

const DIRTY_FILES = {
  'README.md': '# demo\n',
  LICENSE: 'MIT\n',
  '.gitignore': 'node_modules/\n',
  '.env': ['# local only', 'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE', 'AWS_REGION=cn-north-1'].join('\n'),
  'certs/server.key': ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA...'].join('\n'),
  'docs/setup.md': ['# 本机设置', '', '我在 C:\\Users\\王小明\\Desktop\\work 下跑过。'].join('\n'),
}

const BIG_FILES = {
  'README.md': '# demo\n',
  LICENSE: 'MIT\n',
  '.gitignore': 'node_modules/\n',
  'assets/demo.bin': 'x'.repeat(120 * 1024),
}

const created = []
function writeRepo(name, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `repo-audit-e2e-${name}-`))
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

const fixtures = {
  clean: writeRepo('clean', CLEAN_FILES),
  dirty: writeRepo('dirty', DIRTY_FILES),
  big: writeRepo('big', BIG_FILES),
  empty: fs.mkdtempSync(path.join(os.tmpdir(), 'repo-audit-e2e-empty-')),
  tempRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'repo-audit-e2e-root-')),
}
created.push(fixtures.empty, fixtures.tempRoot)

// ---------------------------------------------------------------- 子进程脚本

// String.raw：让子代码里的 \n、\d 之类原样进入子进程源码。
// 注意：子代码里不能出现反引号和 ${，所以它全部用字符串拼接。
const CHILD_SOURCE = String.raw`
import { registerHooks } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const pluginRoot = process.env.E2E_PLUGIN_ROOT
const fixtures = JSON.parse(process.env.E2E_FIXTURES || '{}')

const DEFINE_TOOL_STUB =
  'export const defineTool = (definition) => definition\n' +
  'export default { defineTool }\n'

// 最小 schemastery 桩：只覆盖本插件用到的 object / number().default().description()。
const SCHEMA_STUB = [
  'const chain = () => {',
  '  const api = {',
  '    value: undefined,',
  '    default(v) { api.value = v; return api },',
  '    description() { return api },',
  '  }',
  '  return api',
  '}',
  'export default {',
  '  number() { return chain() },',
  '  object(fields) {',
  '    const project = (input) => {',
  '      const src = input || {}',
  '      const out = {}',
  '      for (const key of Object.keys(fields)) {',
  '        out[key] = src[key] === undefined ? fields[key].value : src[key]',
  '      }',
  '      return out',
  '    }',
  '    project.fields = fields',
  '    return project',
  '  },',
  '}',
].join('\n')

const STUBS = {
  '@deepseek-ai/dsh-tools': DEFINE_TOOL_STUB,
  '@deepseek-ai/schemastery': SCHEMA_STUB,
}

function fakeCtx() {
  const registered = []
  return {
    registered,
    ctx: {
      tools: {
        register(tool) {
          registered.push(tool)
        },
      },
      logger: { info() {}, warn() {}, debug() {} },
    },
  }
}

async function probe(tool, args) {
  try {
    const value = await tool.execute(args)
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    let json = null
    if (typeof value === 'string' && value.trim().startsWith('{')) {
      try {
        json = JSON.parse(value)
      } catch {
        json = null
      }
    }
    return { threw: false, type: typeof value, text, json, head: text.slice(0, 120) }
  } catch (err) {
    return { threw: true, errorName: err && err.name, errorMessage: err && err.message }
  }
}

async function main() {
  if (typeof registerHooks !== 'function') {
    return { ok: false, mode: 'unavailable', stubbed: [], probe: [], reason: 'node:module registerHooks is unavailable' }
  }

  const stubbed = []
  const missing = []
  const url = pathToFileURL(path.join(pluginRoot, 'index.js')).href

  registerHooks({
    resolve(specifier, context, nextResolve) {
      // host 侧模块：无论本机装没装，都用最小桩，保证测试只验证本仓的契约。
      if (specifier === '@deepseek-ai/dsh-tools') {
        return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[specifier]), shortCircuit: true, format: 'module' }
      }
      try {
        return nextResolve(specifier, context)
      } catch (err) {
        if (!err || err.code !== 'ERR_MODULE_NOT_FOUND' || !Object.prototype.hasOwnProperty.call(STUBS, specifier)) throw err
        missing.push(specifier)
        return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[specifier]), shortCircuit: true, format: 'module' }
      }
    },
  })

  const mod = await import(url)
  stubbed.push(...missing)

  const result = { ok: false, mode: stubbed.length ? 'stubbed' : 'direct', stubbed, probe: [] }

  result.exports = {
    name: mod.name,
    inject: mod.inject,
    applyType: typeof mod.apply,
    applyArity: typeof mod.apply === 'function' ? mod.apply.length : -1,
    configType: typeof mod.Config,
    configDefaults: (() => {
      try {
        return mod.Config({})
      } catch (err) {
        return { error: String(err && err.message) }
      }
    })(),
    configOverride: (() => {
      try {
        return mod.Config({ largeFileMB: 10 })
      } catch (err) {
        return { error: String(err && err.message) }
      }
    })(),
  }

  // 1) 正常路径：宿主给配置。
  const first = fakeCtx()
  mod.apply(first.ctx, { largeFileMB: 5, maxFindings: 40 })
  result.registered = first.registered.map((tool) => ({
    name: tool && tool.name,
    description: tool && typeof tool.description === 'string' ? tool.description : null,
    params: tool && tool.parameters ? Object.keys(tool.parameters) : null,
    pathRequired: !!(tool && tool.parameters && tool.parameters.path && tool.parameters.path.required),
    pathType: tool && tool.parameters && tool.parameters.path ? tool.parameters.path.type : null,
    outputSchemaType: tool && tool.output && tool.output.schema ? tool.output.schema.type : null,
    hasExecute: !!(tool && typeof tool.execute === 'function'),
    render: (() => {
      try {
        return tool.output.render({}, 'SAMPLE')
      } catch (err) {
        return { error: String(err && err.message) }
      }
    })(),
  }))

  const byName = {}
  for (const tool of first.registered) byName[tool.name] = tool
  const audit = byName.repo_audit
  const scan = byName.secret_scan

  // 2) 宿主不传 config（字段都有默认值，apply 必须照样工作）。
  const second = fakeCtx()
  mod.apply(second.ctx)
  result.noConfig = { count: second.registered.length, names: second.registered.map((t) => t && t.name) }
  const auditNoConfig = second.registered.find((t) => t && t.name === 'repo_audit')
  result.noConfigProbe = auditNoConfig
    ? Object.assign({ label: 'apply-without-config/repo_audit' }, await probe(auditNoConfig, { path: fixtures.clean }))
    : null

  // 3) 正常行为。
  const behavior = [
    ['repo_audit', audit, 'clean', { path: fixtures.clean }],
    ['repo_audit', audit, 'dirty', { path: fixtures.dirty }],
    ['repo_audit', audit, 'empty-dir', { path: fixtures.empty }],
    ['repo_audit', audit, 'large-file-override', { path: fixtures.big, largeFileMB: 0.05 }],
    ['repo_audit', audit, 'default-threshold', { path: fixtures.big }],
    ['secret_scan', scan, 'dirty', { path: fixtures.dirty }],
    ['secret_scan', scan, 'clean', { path: fixtures.clean }],
  ]
  for (const [tool, impl, label, args] of behavior) {
    result.probe.push(Object.assign({ group: 'behavior', tool, label }, await probe(impl, args)))
  }

  // 4) 错误输入 / 缺参数：宿主不会校验参数，这些值真的会到 execute 手里。
  const invalid = [
    ['missing-parameters', {}],
    ['empty-path', { path: '' }],
    ['blank-path', { path: '   ' }],
    ['null-path', { path: null }],
    ['number-path', { path: 42 }],
    ['object-path', { path: {} }],
    ['array-path', { path: [] }],
    ['not-a-directory', { path: path.join(fixtures.clean, 'README.md') }],
    ['does-not-exist', { path: path.join(fixtures.tempRoot, 'no-such-dir-' + Date.now()) }],
    ['unset-env', { path: '$REPO_AUDIT_E2E_UNSET_VAR' }],
  ]
  for (const [tool, impl] of [['repo_audit', audit], ['secret_scan', scan]]) {
    for (const [label, args] of invalid) {
      result.probe.push(Object.assign({ group: 'invalid', tool, label }, await probe(impl, args)))
    }
    // 多余参数不合法但也不该让调用失败：应当被忽略，正常返回。
    result.probe.push(
      Object.assign(
        { group: 'tolerant', tool, label: 'unknown-extra-args' },
        await probe(impl, { path: fixtures.clean, bogus: true, largeFileMB: 0 }),
      ),
    )
  }

  result.ok = true
  return result
}

let out
try {
  out = await main()
} catch (err) {
  out = {
    ok: false,
    mode: null,
    stubbed: [],
    probe: [],
    reason: String(err && err.message),
    stack: err && err.stack ? String(err.stack) : null,
  }
}
process.stdout.write(JSON.stringify(out))
`

// ---------------------------------------------------------------- 跑一次子进程，缓存结果

let cached = null
function childResult() {
  if (cached) return cached
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-audit-e2e-child-'))
  created.push(dir)
  const script = path.join(dir, 'child.mjs')
  fs.writeFileSync(script, CHILD_SOURCE, 'utf8')

  const res = spawnSync(process.execPath, [script], {
    cwd: fixtures.tempRoot,
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      ...process.env,
      E2E_PLUGIN_ROOT: repoRoot,
      E2E_FIXTURES: JSON.stringify(fixtures),
    },
  })
  if (res.error) throw new Error(`子进程启动失败：${res.error.message}`)
  assert.equal(res.status, 0, `子进程退出码 ${res.status}\nstderr:\n${res.stderr}`)
  let parsed
  try {
    parsed = JSON.parse(res.stdout)
  } catch {
    throw new Error(`子进程输出不是 JSON：\n${res.stdout}\nstderr:\n${res.stderr}`)
  }
  if (!parsed.ok) {
    throw new Error(`子进程没跑完：${parsed.reason}\n${parsed.stack || ''}\nstderr:\n${res.stderr}`)
  }
  cached = parsed
  return cached
}

function env(t) {
  const c = childResult()
  if (c.mode === 'unavailable') {
    t.skip('本机 node 不支持 node:module registerHooks（需要 node >= 22.15），跳过多进程端到端检查')
    return null
  }
  return c
}

function behavior(c, tool, label) {
  const hit = c.probe.find((p) => p.group === 'behavior' && p.tool === tool && p.label === label)
  assert.ok(hit, `缺少探针 ${tool}/${label}`)
  assert.equal(hit.threw, false, `${tool}/${label} 抛异常：${hit.errorMessage}`)
  assert.equal(hit.type, 'string', `${tool}/${label} 的 execute 应返回字符串`)
  return hit
}

function tolerance(c, tool) {
  const hit = c.probe.find((p) => p.group === 'tolerant' && p.tool === tool)
  assert.ok(hit, `缺少探针 ${tool}/unknown-extra-args`)
  return hit
}

// ---------------------------------------------------------------- 入口与注册

describe('插件入口（index.js）与工具注册', () => {
  test('导出 host 需要的 name / inject / apply / Config', (t) => {
    const c = env(t)
    if (!c) return

    assert.equal(typeof c.exports.name, 'string')
    assert.match(c.exports.name, /\S/)
    assert.ok(Array.isArray(c.exports.inject), 'inject 必须是数组')
    assert.ok(c.exports.inject.includes('tools'), `inject 应包含 tools，实际 ${JSON.stringify(c.exports.inject)}`)
    assert.equal(c.exports.applyType, 'function')
    assert.ok(['function', 'object'].includes(c.exports.configType), 'Config 应可被 Schema 消费')
  })

  test('Config 默认 largeFileMB=5 / maxFindings=40，显式配置可覆盖', (t) => {
    const c = env(t)
    if (!c) return

    assert.deepEqual(c.exports.configDefaults, { largeFileMB: 5, maxFindings: 40 })
    assert.deepEqual(c.exports.configOverride, { largeFileMB: 10, maxFindings: 40 })
  })

  test('apply(ctx, config) 注册恰好两个工具，参数与输出契约齐全', (t) => {
    const c = env(t)
    if (!c) return

    assert.equal(c.registered.length, 2, `应注册 2 个工具，实际 ${JSON.stringify(c.registered.map((r) => r.name))}`)
    assert.deepEqual(c.registered.map((r) => r.name).sort(), ['repo_audit', 'secret_scan'])

    for (const tool of c.registered) {
      assert.ok(tool.description && tool.description.length > 20, `${tool.name} 需要非空 description`)
      assert.equal(tool.hasExecute, true, `${tool.name} 需要 execute`)
      assert.equal(tool.pathRequired, true, `${tool.name} 的 path 应为必填`)
      assert.equal(tool.pathType, 'string', `${tool.name} 的 path 应为 string`)
      assert.ok(Array.isArray(tool.params) && tool.params.includes('path'), `${tool.name} 参数里应有 path`)
      assert.equal(tool.outputSchemaType, 'string', `${tool.name} 的 output.schema 应为 { type: 'string' }`)
    }
  })

  test('output.render 把结果包成单个 text 块', (t) => {
    const c = env(t)
    if (!c) return

    for (const tool of c.registered) {
      assert.deepEqual(tool.render, [{ type: 'text', text: 'SAMPLE' }], `${tool.name} 的 render 输出形状不对`)
    }
  })

  test('宿主不传 config 时 apply(ctx) 仍注册两个工具并能执行', (t) => {
    const c = env(t)
    if (!c) return

    assert.equal(c.noConfig.count, 2)
    assert.deepEqual([...c.noConfig.names].sort(), ['repo_audit', 'secret_scan'])
    assert.ok(c.noConfigProbe, '缺省配置下 repo_audit 应能执行')
    assert.equal(c.noConfigProbe.threw, false, `缺省配置下执行抛异常：${c.noConfigProbe.errorMessage}`)
    assert.match(c.noConfigProbe.text, /verdict: OK/)
  })
})

// ---------------------------------------------------------------- 正常行为

describe('repo_audit：端到端执行', () => {
  test('干净目录 → OK，扫描文件数与实际文件数一致', (t) => {
    const c = env(t)
    if (!c) return

    const hit = behavior(c, 'repo_audit', 'clean')
    assert.match(hit.text, /verdict: OK/)
    assert.match(hit.text, /## credentials \(0\)/)

    const scanned = /(\d+) files scanned/.exec(hit.text)
    assert.ok(scanned, '报告里应有扫描文件数')
    assert.equal(Number(scanned[1]), Object.keys(CLEAN_FILES).length)
  })

  test('命中凭据 → BLOCK，报告带文件:行号', (t) => {
    const c = env(t)
    if (!c) return

    const hit = behavior(c, 'repo_audit', 'dirty')
    assert.match(hit.text, /verdict: BLOCK/)
    const count = /## credentials \((\d+)\)/.exec(hit.text)
    assert.ok(count, '报告里应有 credentials 计数')
    assert.ok(Number(count[1]) >= 1)
    assert.ok(hit.text.includes('.env:2'), `报告应带 .env:2 这样的 file:line，实际：\n${hit.text.slice(0, 600)}`)
  })

  test('空目录 → NEEDS-WORK，扫描 0 个文件', (t) => {
    const c = env(t)
    if (!c) return

    const hit = behavior(c, 'repo_audit', 'empty-dir')
    assert.match(hit.text, /verdict: NEEDS-WORK/)
    const scanned = /(\d+) files scanned/.exec(hit.text)
    assert.ok(scanned, '报告里应有扫描文件数')
    assert.equal(Number(scanned[1]), 0)
  })

  test('largeFileMB 参数覆盖默认阈值（默认阈值下不出现该文件）', (t) => {
    const c = env(t)
    if (!c) return

    const strict = behavior(c, 'repo_audit', 'large-file-override')
    assert.ok(strict.text.includes('assets/demo.bin'), `覆盖阈值后应列出大文件，实际：\n${strict.text.slice(0, 600)}`)

    const lenient = behavior(c, 'repo_audit', 'default-threshold')
    assert.ok(!lenient.text.includes('assets/demo.bin'), '默认 5 MB 阈值下不应列出 0.1 MB 文件')
  })
})

describe('secret_scan：端到端执行', () => {
  test('脏目录 → JSON 结构完整、path 已解析、计数与实际文件数一致', (t) => {
    const c = env(t)
    if (!c) return

    const hit = behavior(c, 'secret_scan', 'dirty')
    assert.ok(hit.json, `secret_scan 应返回 JSON，实际开头：${hit.head}`)
    assert.equal(hit.json.path, path.resolve(fixtures.dirty))
    assert.equal(hit.json.filesScanned, Object.keys(DIRTY_FILES).length)
    assert.ok(hit.json.findings >= 1, '脏目录应至少命中一条凭据')
    assert.equal(hit.json.findings, hit.json.hits.length)
    assert.ok(Array.isArray(hit.json.hits))

    for (const h of hit.json.hits) {
      assert.deepEqual(Object.keys(h).sort(), ['file', 'kind', 'line', 'sample'])
      assert.equal(typeof h.file, 'string')
      assert.equal(typeof h.kind, 'string')
      assert.equal(typeof h.line, 'number')
      assert.ok(h.line >= 1)
      assert.equal(typeof h.sample, 'string')
    }
    assert.ok(hit.json.hits.some((h) => h.kind === 'AWS access key'), '应命中 AWS access key')
  })

  test('干净目录 → findings 0，hits 为空数组', (t) => {
    const c = env(t)
    if (!c) return

    const hit = behavior(c, 'secret_scan', 'clean')
    assert.ok(hit.json, 'secret_scan 应返回 JSON')
    assert.equal(hit.json.findings, 0)
    assert.deepEqual(hit.json.hits, [])
  })
})

// ---------------------------------------------------------------- 错误输入

describe('错误输入：不抛未捕获异常，返回可读错误', () => {
  test('repo_audit：缺参 / 类型错误 / 路径不存在都返回 ERROR 文本', (t) => {
    const c = env(t)
    if (!c) return

    const cases = c.probe.filter((p) => p.group === 'invalid' && p.tool === 'repo_audit')
    assert.ok(cases.length >= 8, `错误输入用例太少：${cases.length}`)

    for (const p of cases) {
      assert.equal(p.threw, false, `repo_audit/${p.label} 抛了 ${p.errorName}: ${p.errorMessage}`)
      assert.equal(p.type, 'string', `repo_audit/${p.label} 应返回字符串`)
      assert.match(p.text, /ERROR/, `repo_audit/${p.label} 应返回错误说明，实际：${p.head}`)
      assert.ok(!/\n\s+at\s/.test(p.text), `repo_audit/${p.label} 不应泄漏调用栈`)
    }
  })

  test('secret_scan：缺参 / 类型错误 / 路径不存在都返回 JSON 错误对象', (t) => {
    const c = env(t)
    if (!c) return

    const cases = c.probe.filter((p) => p.group === 'invalid' && p.tool === 'secret_scan')
    assert.ok(cases.length >= 8, `错误输入用例太少：${cases.length}`)

    for (const p of cases) {
      assert.equal(p.threw, false, `secret_scan/${p.label} 抛了 ${p.errorName}: ${p.errorMessage}`)
      assert.equal(p.type, 'string', `secret_scan/${p.label} 应返回字符串`)
      assert.ok(p.json, `secret_scan/${p.label} 应返回可解析 JSON，实际：${p.head}`)
      assert.equal(typeof p.json.error, 'string', `secret_scan/${p.label} 的 error 应为字符串`)
      assert.match(p.json.error, /ERROR/, `secret_scan/${p.label} 的 error 应说明原因，实际：${p.head}`)
      assert.equal(typeof p.json.path, 'string', `secret_scan/${p.label} 应回显 path 字符串`)
    }
  })

  test('多余参数被忽略：两个工具都正常返回，不误报错', (t) => {
    const c = env(t)
    if (!c) return

    const auditExtra = tolerance(c, 'repo_audit')
    assert.equal(auditExtra.threw, false, `repo_audit 多余参数抛异常：${auditExtra.errorMessage}`)
    assert.ok(!/ERROR/.test(auditExtra.text), `repo_audit 多余参数不应报错：${auditExtra.head}`)
    assert.match(auditExtra.text, /verdict: OK/)

    const scanExtra = tolerance(c, 'secret_scan')
    assert.equal(scanExtra.threw, false, `secret_scan 多余参数抛异常：${scanExtra.errorMessage}`)
    assert.ok(scanExtra.json, `secret_scan 多余参数应返回 JSON：${scanExtra.head}`)
    assert.equal(scanExtra.json.error, undefined, `secret_scan 多余参数不应报错：${scanExtra.head}`)
    assert.equal(scanExtra.json.findings, 0)
  })
})
