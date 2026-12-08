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
//   - 规则（lib/scan.js）与工具定义（lib/tools.js）都不依赖 DSH 运行时，
//     index.js 只做 Config 与注册，测试和命令行示例跑的是同一份实现。

import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createAuditTool, createSecretScanTool } from './lib/tools.js'

export const name = 'repo-audit'
export const inject = ['tools']

export const Config = Schema.object({
  largeFileMB: Schema.number().default(5).description('超过这个大小的文件会被列为「可能不该提交」。'),
  maxFindings: Schema.number().default(40).description('每类问题最多列出的条数。'),
})

export function apply(ctx, config) {
  ctx.tools.register(defineTool(createAuditTool(config)))
  ctx.tools.register(defineTool(createSecretScanTool()))
}
