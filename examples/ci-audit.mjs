#!/usr/bin/env node
// Run repo_audit / secret_scan without the DSH UI — handy for a local pre-push
// check or as a deterministic GitHub Actions gate.
//
//   node examples/ci-audit.mjs [path] [--fail-on block|needs-work|never] [--json]
//
// The plugin itself stays a normal DSH plugin: this file only wires the two
// registered tools to a throwaway context and prints their results.

import path from 'node:path'
import { apply } from '../index.js'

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

const tools = new Map()
apply({ tools: { register: (tool) => tools.set(tool.name, tool) } }, { largeFileMB: 5, maxFindings: 40 })

const audit = await tools.get('repo_audit').execute({ path: target })
const scan = await tools.get('secret_scan').execute({ path: target })
const secrets = JSON.parse(scan)
const verdict = /verdict: ([A-Z-]+)/.exec(audit)?.[1] ?? 'UNKNOWN'

if (args.includes('--json')) {
  console.log(JSON.stringify({ target, verdict, credentialHits: secrets.findings, filesScanned: secrets.filesScanned, secrets }, null, 2))
} else {
  console.log(audit)
  console.log('')
  console.log('## secret_scan (JSON, suitable for a CI gate)')
  console.log(scan)
}

const rank = { OK: 0, 'NEEDS-WORK': 1, BLOCK: 2 }
const threshold = failOn === 'never' ? Infinity : { block: rank.BLOCK, 'needs-work': rank['NEEDS-WORK'] }[failOn]
process.exit((rank[verdict] ?? 0) >= threshold ? 1 : 0)
