// 两个工具的定义（纯对象，不依赖 DSH 运行时）。
//
// index.js 只负责把它们交给 defineTool / ctx.tools.register；测试直接调用
// createAuditTool().execute(...)，校验的是同一份行为和同一段提示词。

import { auditDirectory, resolveAuditRoot, secretScanJson } from './scan.js'

export const REPO_AUDIT_DESCRIPTION =
  'Audit a directory for the things that should block a public release: credential-shaped strings, ' +
  'local absolute paths inside publishable text, missing README/LICENSE/.gitignore, and oversized ' +
  'files. Returns a verdict plus line-accurate findings so each hit can be checked by hand. ' +
  'Use before pushing a project to a public remote, not for ordinary local changes.'

export const SECRET_SCAN_DESCRIPTION =
  'Fast credential-shaped-string scan over a directory, returned as JSON. Reports the pattern kind, ' +
  'file, line and a short sample so every hit stays verifiable. Suitable for CI gates: treat a ' +
  'non-empty result as "look at these before publishing".'

export function createAuditTool(config = {}) {
  return {
    name: 'repo_audit',
    description: REPO_AUDIT_DESCRIPTION,
    parameters: {
      path: { type: 'string', required: true, description: 'Directory to audit (absolute, or ~ / $ENV expanded).' },
      largeFileMB: { type: 'number', description: 'Overrides the configured large-file threshold.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const resolved = resolveAuditRoot(args.path)
      if (resolved.error) return resolved.error
      const effective = { ...config, ...(args.largeFileMB ? { largeFileMB: args.largeFileMB } : {}) }
      return auditDirectory(resolved.root, effective).text
    },
  }
}

export function createSecretScanTool() {
  return {
    name: 'secret_scan',
    description: SECRET_SCAN_DESCRIPTION,
    parameters: {
      path: { type: 'string', required: true, description: 'Directory to scan.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const resolved = resolveAuditRoot(args.path)
      if (resolved.error) return JSON.stringify({ error: resolved.error, path: String(args.path ?? '') })
      return secretScanJson(resolved.root)
    },
  }
}
