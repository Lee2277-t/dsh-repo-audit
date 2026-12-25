import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'

import { buildSarif, filterBaseline, redactSample, scanSecrets, walkFiles } from '../lib/scan.js'

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const cli = path.join(repoRoot, 'examples', 'ci-audit.mjs')

const created = []
function tmpRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-audit-ci-'))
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

function runCli(args, cwd = repoRoot) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' })
}

const FAKE_KEY = 'AKIA' + 'IOSFODNN7EXAMPLE'
const BASE_FILES = {
  'README.md': '# demo\n',
  LICENSE: 'MIT\n',
  '.gitignore': 'node_modules/\n',
}

describe('gitleaks-inspired CI features', () => {
  test('redactSample masks secret core while preserving short prefix/suffix', () => {
    const redacted = redactSample(`key=${FAKE_KEY}`, FAKE_KEY)
    assert.ok(!redacted.includes(FAKE_KEY))
    assert.ok(redacted.includes('AKIA***LE'))
  })

  test('--redact removes raw secret from JSON & SARIF output', () => {
    const root = tmpRepo({ ...BASE_FILES, '.env': `AWS_ACCESS_KEY_ID=${FAKE_KEY}\n` })
    const res = runCli([root, '--format', 'sarif', '--redact'])
    assert.equal(res.status, 1)
    assert.ok(!res.stdout.includes(FAKE_KEY))
    const sarif = JSON.parse(res.stdout)
    assert.equal(sarif.version, '2.1.0')
    assert.equal(sarif.runs[0].tool.driver.name, 'dsh-repo-audit')
    assert.equal(sarif.runs[0].results.length, 1)
    assert.equal(sarif.runs[0].results[0].level, 'error')
  })

  test('--write-baseline and --baseline suppress legacy debt and catch new leaks', () => {
    const root = tmpRepo({ ...BASE_FILES, '.env': `AWS_ACCESS_KEY_ID=${FAKE_KEY}\n` })
    const baseline = path.join(os.tmpdir(), `baseline-${Date.now()}.json`)
    created.push(baseline)

    const gen = runCli([root, '--write-baseline', baseline, '--fail-on', 'never'])
    assert.equal(gen.status, 0)

    const cleanRes = runCli([root, '--baseline', baseline, '--format', 'json', '--redact'])
    assert.equal(cleanRes.status, 0)
    const cleanJson = JSON.parse(cleanRes.stdout)
    assert.equal(cleanJson.credentialHits, 0)
    assert.equal(cleanJson.suppressed, 1)

    // Add a second new secret -> must block again
    fs.writeFileSync(path.join(root, 'new.env'), `OPENAI=sk-${'a'.repeat(24)}\n`, 'utf8')
    const newRes = runCli([root, '--baseline', baseline, '--format', 'json', '--redact'])
    assert.equal(newRes.status, 1)
    const newJson = JSON.parse(newRes.stdout)
    assert.equal(newJson.credentialHits, 1)
    assert.equal(newJson.suppressed, 1)
  })

  test('--staged only scans git-staged files', () => {
    const root = tmpRepo({ ...BASE_FILES, 'clean.js': 'export const ok = 1\n' })
    spawnSync('git', ['init'], { cwd: root })
    spawnSync('git', ['add', 'README.md', 'LICENSE', '.gitignore', 'clean.js'], { cwd: root })
    // Unstaged secret should be ignored in --staged mode
    fs.writeFileSync(path.join(root, 'unstaged.env'), `AWS_ACCESS_KEY_ID=${FAKE_KEY}\n`, 'utf8')
    const okRes = runCli([root, '--staged', '--redact', '--format', 'json'])
    assert.equal(okRes.status, 0)
    assert.equal(JSON.parse(okRes.stdout).credentialHits, 0)

    spawnSync('git', ['add', 'unstaged.env'], { cwd: root })
    const failRes = runCli([root, '--staged', '--redact', '--format', 'json'])
    assert.equal(failRes.status, 1)
    assert.equal(JSON.parse(failRes.stdout).credentialHits, 1)
  })

  test('library helpers buildSarif and filterBaseline work directly', () => {
    const root = tmpRepo({ ...BASE_FILES, '.env': `AWS_ACCESS_KEY_ID=${FAKE_KEY}\n` })
    const hits = scanSecrets(root, walkFiles(root), { redact: true, fingerprint: true })
    assert.equal(hits.length, 1)
    const filtered = filterBaseline(hits, new Set([hits[0].fingerprint]))
    assert.equal(filtered.active.length, 0)
    assert.equal(filtered.suppressed, 1)
    const sarif = buildSarif({ secrets: hits, leaks: [] })
    assert.equal(sarif.runs[0].results.length, 1)
  })

  test('.repo-audit.json supports ignorePaths, ignoreKinds, and extraSecretPatterns', () => {
    const customTok = 'MYCORP_' + '9z8y7x6w5v4u3t2s1r0q'
    const root = tmpRepo({
      ...BASE_FILES,
      '.repo-audit.json': JSON.stringify({
        ignorePaths: ['fixtures/**'],
        ignoreKinds: ['AWS access key'],
        extraSecretPatterns: [{ name: 'MyCorp token', pattern: 'MYCORP_[A-Za-z0-9]{16,}' }],
      }),
      'fixtures/sample.env': `AWS_ACCESS_KEY_ID=${FAKE_KEY}\n`,
      'src/leak.js': `const tok = "${customTok}"\n`,
      'src/ignored-kind.env': `AWS_ACCESS_KEY_ID=${FAKE_KEY}\n`,
    })
    const res = runCli([root, '--format', 'json', '--redact'])
    assert.equal(res.status, 1)
    const data = JSON.parse(res.stdout)
    assert.equal(data.credentialHits, 1)
    assert.equal(data.secrets.hits[0].kind, 'MyCorp token')
    assert.ok(!res.stdout.includes(customTok))
  })

  test('--entropy flags high-entropy tokens and ignores pure hex digests', () => {
    const highEntropy = 'Zx9#mK2pQ7vL4nR8wT1yB6cF3jH5'.replace('#', 'a')
    const shaHex = 'a3f5c8d2e1b49067f2a8c3d5e7b90123456789abcdef0123456789abcdef0123'
    const root = tmpRepo({
      ...BASE_FILES,
      'src/config.js': `const s = "${highEntropy}"\nconst digest = "${shaHex}"\n`,
    })
    const res = runCli([root, '--entropy', '--redact', '--format', 'json'])
    assert.equal(res.status, 0)
    const data = JSON.parse(res.stdout)
    assert.ok(Array.isArray(data.entropyFindings))
    assert.equal(data.entropyFindings.length, 1)
    assert.ok(data.entropyFindings[0].entropy >= 4.5)
    assert.ok(!res.stdout.includes(highEntropy))
  })
})
