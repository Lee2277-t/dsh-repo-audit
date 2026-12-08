#!/usr/bin/env node
// Run repo_audit / secret_scan without the DSH UI — handy for a local pre-push
// check or as a deterministic GitHub Actions gate.
//
//   node examples/ci-audit.mjs [path] [--fail-on block|needs-work|never] [--json]
//
// 这里直接调用 lib/scan.js：和插件里的两个工具是同一份实现，但不需要安装
// DSH 运行期依赖，clone 下来就能跑。
//
// 退出码：0 未达阈值 / 1 达到阈值 / 2 参数错误。

import fs from 'node:fs'
import path from 'node:path'
import { auditDirectory, secretScanData } from '../lib/scan.js'

const args = process.argv.slice(2)
const flagValue = (name) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const failOn = flagValue('--fail-on') ?? 'block'
if (!['block', 'needs-work', 'never'].includes(failOn)) {
  console.error('--fail-on must be block, needs-work or never')
  process.exit(2)
}
const target = path.resolve(args.find((arg) => !arg.startsWith('--') && arg !== failOn) ?? '.')

let stat
try {
  stat = fs.statSync(target)
} catch {
  console.error(`path does not exist: ${target}`)
  process.exit(2)
}
if (!stat.isDirectory()) {
  console.error(`not a directory: ${target}`)
  process.exit(2)
}

const audit = auditDirectory(target, { largeFileMB: 5, maxFindings: 40 })
const secrets = secretScanData(target)

if (args.includes('--json')) {
  console.log(JSON.stringify({ target, verdict: audit.verdict, credentialHits: secrets.findings, filesScanned: secrets.filesScanned, secrets }, null, 2))
} else {
  console.log(audit.text)
  console.log('')
  console.log('## secret_scan (JSON, suitable for a CI gate)')
  console.log(JSON.stringify(secrets, null, 2))
}

const rank = { OK: 0, 'NEEDS-WORK': 1, BLOCK: 2 }
const threshold = failOn === 'never' ? Infinity : { block: rank.BLOCK, 'needs-work': rank['NEEDS-WORK'] }[failOn]
process.exit((rank[audit.verdict] ?? 0) >= threshold ? 1 : 0)
