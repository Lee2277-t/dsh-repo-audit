#!/usr/bin/env node
// Run repo_audit / secret_scan without the DSH UI — handy for a local pre-push
// check or as a deterministic GitHub Actions gate.
//
//   node examples/ci-audit.mjs [path]
//     [--fail-on block|needs-work|never]
//     [--format text|json|sarif | --json]
//     [--redact] [--staged] [--entropy] [--entropy-threshold 4.5]
//     [--config .repo-audit.json]
//     [--baseline file.json] [--write-baseline file.json]
//
// Exit codes: 0 below threshold / 1 at or above threshold / 2 usage error.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  MAX_FILES,
  buildReport,
  buildSarif,
  filterBaseline,
  filterIgnoredFiles,
  fingerprintSecret,
  loadAuditConfig,
  scanHighEntropy,
  scanLeaks,
  scanSecrets,
  walkFiles,
} from '../lib/scan.js'

const args = process.argv.slice(2)
const valueFlags = new Set(['--fail-on', '--format', '--baseline', '--write-baseline', '--config', '--entropy-threshold'])
const flagValue = (name) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

const failOn = flagValue('--fail-on') ?? 'block'
if (!['block', 'needs-work', 'never'].includes(failOn)) {
  console.error('--fail-on must be block, needs-work or never')
  process.exit(2)
}

const format = flagValue('--format') ?? (args.includes('--json') ? 'json' : 'text')
if (!['text', 'json', 'sarif'].includes(format)) {
  console.error('--format must be text, json or sarif')
  process.exit(2)
}

const positional = []
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (valueFlags.has(a)) { i++; continue }
  if (a.startsWith('--')) continue
  positional.push(a)
}
const target = path.resolve(positional[0] ?? '.')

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

const redact = args.includes('--redact')
const staged = args.includes('--staged')
const enableEntropy = args.includes('--entropy')
const entropyThresholdRaw = flagValue('--entropy-threshold')
const entropyThreshold = entropyThresholdRaw !== undefined ? Number(entropyThresholdRaw) : 4.5
if (!Number.isFinite(entropyThreshold) || entropyThreshold <= 0) {
  console.error('--entropy-threshold must be a positive number')
  process.exit(2)
}
const configPath = flagValue('--config')
const baselinePath = flagValue('--baseline')
const writeBaselinePath = flagValue('--write-baseline')

let auditConfig
try {
  auditConfig = loadAuditConfig(target, configPath)
} catch (err) {
  console.error(`failed to load config: ${err.message}`)
  process.exit(2)
}

let files
if (staged) {
  try {
    const out = execFileSync(
      'git',
      ['-C', target, 'diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
      { encoding: 'utf8' },
    )
    files = out.split('\0').filter(Boolean).map((relPath) => path.join(target, relPath)).filter((f) => fs.existsSync(f))
  } catch (err) {
    console.error(`--staged requires a git repository: ${err.message}`)
    process.exit(2)
  }
} else {
  files = walkFiles(target, MAX_FILES)
}
files = filterIgnoredFiles(target, files, auditConfig.ignorePaths)

const rawHits = scanSecrets(target, files, {
  redact,
  fingerprint: true,
  extraPatterns: auditConfig.extraPatterns,
  ignoreKinds: auditConfig.ignoreKinds,
})
const entropyHits = enableEntropy ? scanHighEntropy(target, files, { threshold: entropyThreshold, redact }) : []
const leaks = scanLeaks(target, files, 40)

if (writeBaselinePath) {
  const baseline = {
    schema: 'dsh-repo-audit-baseline-1',
    fingerprints: [...new Set(rawHits.map((h) => h.fingerprint ?? fingerprintSecret(h)))].sort(),
  }
  fs.mkdirSync(path.dirname(path.resolve(writeBaselinePath)), { recursive: true })
  fs.writeFileSync(path.resolve(writeBaselinePath), JSON.stringify(baseline, null, 2) + '\n', 'utf8')
}

let baselineSet = new Set()
if (baselinePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.resolve(baselinePath), 'utf8'))
    const list = Array.isArray(parsed) ? parsed : (parsed.fingerprints ?? [])
    baselineSet = new Set(list.map(String))
  } catch (err) {
    console.error(`failed to read --baseline ${baselinePath}: ${err.message}`)
    process.exit(2)
  }
}

const { active: activeWithFp, suppressed } = filterBaseline(rawHits, baselineSet)
const activeHits = activeWithFp.map(({ fingerprint: _fp, ...rest }) => rest)
const secrets = {
  path: target,
  filesScanned: files.length,
  findings: activeHits.length,
  suppressed,
  hits: activeHits,
}
// Preserve baseline fingerprints for SARIF partialFingerprints
const sarifHits = activeWithFp

const reportText = buildReport(target, files, { largeFileMB: 5, maxFindings: 40, redact })
const rawVerdict = /verdict: ([A-Z-]+)/.exec(reportText)?.[1] ?? 'UNKNOWN'
const verdict = rawVerdict === 'BLOCK' && activeHits.length === 0 ? (reportText.includes('missing ') && /missing [^,]+,/.test(reportText) ? 'NEEDS-WORK' : 'OK') : rawVerdict

if (format === 'sarif') {
  console.log(JSON.stringify(buildSarif({ secrets: sarifHits, leaks: [...leaks, ...entropyHits] }), null, 2))
} else if (format === 'json') {
  const payload = { target, verdict, credentialHits: activeHits.length, suppressed, filesScanned: secrets.filesScanned, secrets }
  if (enableEntropy) payload.entropyFindings = entropyHits
  console.log(JSON.stringify(payload, null, 2))
} else {
  console.log(reportText)
  if (suppressed > 0) console.log(`(baseline suppressed ${suppressed} credential finding(s))`)
  if (enableEntropy) console.log(`(entropy scan >= ${entropyThreshold}: ${entropyHits.length} candidate(s))`)
  console.log('')
  console.log('## secret_scan (JSON, suitable for a CI gate)')
  console.log(JSON.stringify(secrets, null, 2))
}

const rank = { OK: 0, 'NEEDS-WORK': 1, BLOCK: 2 }
const threshold = failOn === 'never' ? Infinity : { block: rank.BLOCK, 'needs-work': rank['NEEDS-WORK'] }[failOn]
process.exit((rank[verdict] ?? 0) >= threshold ? 1 : 0)
