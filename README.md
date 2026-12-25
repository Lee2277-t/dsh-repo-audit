# repo-audit

**中文** · [English](README.en.md)

[![ci](https://github.com/Lee2277-t/repo-audit/actions/workflows/ci.yml/badge.svg)](https://github.com/Lee2277-t/repo-audit/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> 原名 `dsh-repo-audit`（npm 包名 `@lee2277/dsh-repo-audit` 保持兼容，旧 GitHub 地址自动 301 跳转）。

把一个目录推到公开仓库之前，先机器扫一遍：凭据特征、本机绝对路径、缺失的
README/LICENSE/.gitignore、超阈值大文件，一次跑完，每条命中都带文件:行号和原文片段。

**[样例报告](docs/sample-report.md)**：两个公开仓库的真实扫描，其中一份把发布拦了下来 ｜
**[30 秒上手](#30-秒上手)**

## 30 秒上手

```bash
# 1. 装进当前 DSH profile
dsh plugin add github:Lee2277-t/repo-audit
```

```text
# 2. 在 DSH 里让它体检一个目录
repo_audit({ path: "D:/work/my-project" })
```

不想开 DSH 界面、或者要放进 CI，可以用仓库自带的命令行示例（**零依赖**，clone 下来就能跑，
不需要 `npm install`）：

```bash
git clone https://github.com/Lee2277-t/repo-audit
node repo-audit/examples/ci-audit.mjs D:/work/my-project --fail-on block

# 借鉴 gitleaks：仅扫暂存区、日志脱敏、基线降噪、SARIF 2.1.0、高熵候选与自定义规则配置
node repo-audit/examples/ci-audit.mjs . --staged --redact --format sarif
node repo-audit/examples/ci-audit.mjs . --write-baseline .repo-audit-baseline.json --fail-on never
node repo-audit/examples/ci-audit.mjs . --baseline .repo-audit-baseline.json --redact --entropy --fail-on block
```

仓库同时提供 `.pre-commit-hooks.yaml`，也支持在目标目录放 `.repo-audit.json`（或 `--config`）配置 `ignorePaths`、`ignoreKinds` 与 `extraSecretPatterns`。`--fail-on block` 时，凭据命中会以非 0 退出，可以直接当发布门禁；完整用法见 [docs/sample-report.md](docs/sample-report.md)。

### 跨 Harness 通用接入（MCP Server，不限 DSH）

仓库内置零依赖标准 stdio MCP Server（[`bin/mcp-server.mjs`](bin/mcp-server.mjs)，同时支持 NDJSON 与 `Content-Length` 帧），可直接接入 **Antigravity、Claude Code、Codex、Cursor、OpenCode、DSH、Windsurf** 等任意支持 MCP 的宿主，无需 `npm install`：

```json
{
  "mcpServers": {
    "repo-audit": {
      "command": "node",
      "args": ["/path/to/repo-audit/bin/mcp-server.mjs"]
    }
  }
}
```

暴露 `repo_audit` 与 `secret_scan` 两个工具。

## 为什么

发布前最容易漏的不是功能，是**顺带提交的东西**：一个 `.env`、一段带令牌的调试代码、
自己机器上的绝对路径、一个 80 MB 的视频。这些一旦进了 git 历史就很难彻底清掉。

## 工具

### `repo_audit`

全量体检，给一个判定（下面是示意输出，真实样例见 [docs/sample-report.md](docs/sample-report.md)）：

```
repo_audit D:\work\my-project
142 files scanned · verdict: BLOCK

## credentials (1)
- GitHub token  src/config.js:12
    const token = "ghp_AAAA..."   // TODO 换掉

## local paths in publishable text (2)
- docs/setup.md:8  中文用户目录  在 C:\Users\王小明\Desktop 下跑过

## docs (missing LICENSE)
- README: yes
- LICENSE: NO
- .gitignore: yes

## large files (1, >= 5 MB)
- assets/demo.mp4  82.4 MB

> BLOCK: 命中凭据特征。这些文件在删除或改为占位符之前不要公开。
> 命中不等于泄漏——逐条看 sample，确认是真凭据还是示例/正则。
```

判定规则：命中凭据 → `BLOCK`；文档缺两项以上 → `NEEDS-WORK`；否则 `OK`。

### `secret_scan`

只扫凭据，返回 JSON，适合放进 CI：

```
secret_scan({ path: "." })
```

```json
{
  "filesScanned": 142,
  "findings": 1,
  "hits": [{ "kind": "GitHub token", "file": "src/config.js", "line": 12, "sample": "const token = \"ghp_AAAA...\"" }]
}
```

## 检查项

规则表在 [`lib/scan.js`](lib/scan.js)，每条都有 `tests/scan.test.mjs` 的命中/不误报夹具。

| 类别 | 规则 | 命中示例 | 不误报 |
| --- | --- | --- | --- |
| 凭据 | GitHub token（`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`）、fine-grained PAT（`github_pat_`） | `ghp_` + 36 位 | `ghp_abc123` 这类短示例 |
| 凭据 | Slack token（`xox[baprs]-`）、应用级 token（`xapp-1-`） | `xoxb-123…` | `xoxb-1` |
| 凭据 | 私钥 PEM 头：RSA / EC / DSA / OPENSSH / ENCRYPTED / `PGP PRIVATE KEY BLOCK` | `-----BEGIN ENCRYPTED PRIVATE KEY-----` | `-----BEGIN PUBLIC KEY-----`、`CERTIFICATE` |
| 凭据 | AWS `AKIA…`、Google `AIza…`、OpenAI 风格 `sk-…`、Stripe `sk_live_`/`rk_test_`、Bearer 字面量 | `AKIA` + 16 位 | 正则源码里的 `AKIA[0-9A-Z]{16}` |
| 路径 | 中文用户目录：`C:\Users\王小明\…` | 中文真实用户名 | `C:\Users\用户名\…`、`***`、`xxx`、`张三` |
| 路径 | Windows / Unix 用户目录、盘符绝对路径（含中文项目目录） | `D:\开发\my-app` | `%USERPROFILE%`、`~/…`、`C:\Windows`、`C:\Program Files` |
| 文档 | README / LICENSE / .gitignore 是否齐全 | 缺两项 → `NEEDS-WORK` | — |
| 体积 | 超过 `largeFileMB`（默认 5 MB）的文件 | 82 MB 的 mp4 | — |

命中不是判定：每条都带文件:行号与原文片段，示例占位符和文档片段也会被列出来，
需要人看一眼。

## 在 CI 里跑（GitHub Action）

把审计做成 PR 的硬门禁：`verdict` 到 `BLOCK` 就非 0 退出。示例只用官方
`actions/checkout` / `actions/setup-node` 动作，待审仓库和插件各自 checkout 到一个目录，
不会向你的仓库写任何东西：

```yaml
name: repo-audit

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          path: target

      - uses: actions/checkout@v4
        with:
          repository: Lee2277-t/dsh-repo-audit
          path: plugin

      - uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: repo_audit
        run: node plugin/examples/ci-audit.mjs target --fail-on block
```

`examples/ci-audit.mjs` 不依赖 DSH 运行时，所以工作流里不需要额外的 `npm install`。
`--fail-on` 控制门禁阈值：默认 `block`（只拦凭据），`needs-work` 会把文档缺失也当失败，
`never` 只打印报告、不失败。工作流里的 `target` 就是要审计的 checkout 根目录。

## 设计取舍

**只报能用一句话解释清楚的问题。** 不做代码风格、不做依赖漏洞、不做许可证兼容——
那些各有专门的工具，混在一起只会让报告没人看。

**每条命中都带原文片段。** 正则必然有误报，用户得能自己判断。报告里写死"这不是判定，
是线索"。

**跳过 `node_modules`、`dist`、`.git` 等目录。** 它们不该被审计，也不该被提交。

## English

`dsh-repo-audit` is a DSH plugin that audits a project directory before it is pushed to a
public remote. It flags credential-shaped strings (GitHub tokens and fine-grained PATs,
Slack tokens, AWS/Google/OpenAI/Stripe keys, PEM private-key headers), local absolute paths
inside publishable text (including Chinese user directories), missing README / LICENSE /
`.gitignore`, and files above the size limit, with the file, line and a short sample for
every hit. Hits are leads, not verdicts: regex matches still need a human look. Install with
`dsh plugin add github:Lee2277-t/dsh-repo-audit` and call `repo_audit` / `secret_scan`. Two
real scans are in [docs/sample-report.md](docs/sample-report.md), and
`examples/ci-audit.mjs` runs the same checks as a deterministic, dependency-free CI gate.

## 安装

```
dsh plugin add github:Lee2277-t/dsh-repo-audit
```

## 配置

```yaml
largeFileMB: 5
maxFindings: 40
```

## 测试

```bash
npm test                              # node --test "tests/*.test.mjs"（39 项）
node examples/ci-audit.mjs . --json   # 命令行 + JSON，CI 用的就是它
```

夹具全部用 `node:fs` 写在系统临时目录里（干净仓库、凭据仓库、文档缺失、大文件、
每条规则的命中/不误报、`--fail-on` 退出码、`--json` 字段），跑完自动删除；
不联网、不需要 `npm install`。CI 每次 push 都会跑一遍。测试文件里带凭据形状的字符串，
所以拿 `repo_audit` 扫本仓库自身会命中——那不是泄漏，是夹具。

## 限制

- 正则匹配，不认 base64 编码后的密钥。
- 大文件按字节数判断，不看内容类型。
- 不读 git 历史，只管工作区当前文件。
- 中文脱敏写法（`用户名`、`***`、`xxx`、`张三`）按占位符处理、不上报——
  代价是真有人叫这些名字时会漏掉；宁可少报一次噪声，也不要让每次扫描都红。
- 命中不等于泄漏：示例路径、占位符、文档里的演示片段都会被列出来，需要人工确认。

## 许可

MIT。


## 包名

npm 上的包名是 `@lee2277/dsh-repo-audit`（未加作用域的 `dsh-repo-audit` 与本项目无关，请不要安装）。
安装走 DSH 插件目录、`git clone`，或 `dsh plugin --profile <profile> add github:Lee2277-t/dsh-repo-audit`。

