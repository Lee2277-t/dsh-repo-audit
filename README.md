# dsh-repo-audit

[![ci](https://github.com/Lee2277-t/dsh-repo-audit/actions/workflows/ci.yml/badge.svg)](https://github.com/Lee2277-t/dsh-repo-audit/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

把一个目录推到公开仓库之前，先机器扫一遍：凭据特征、本机绝对路径、缺失的
README/LICENSE/.gitignore、超阈值大文件，一次跑完，每条命中都带文件:行号和原文片段。

**[样例报告](docs/sample-report.md)**：两个公开仓库的真实扫描，其中一份把发布拦了下来 ｜
**[30 秒上手](#30-秒上手)**

## 30 秒上手

```bash
# 1. 装进当前 DSH profile
dsh plugin add github:Lee2277-t/dsh-repo-audit
```

```text
# 2. 在 DSH 里让它体检一个目录
repo_audit({ path: "D:/work/my-project" })
```

不想开 DSH 界面、或者要放进 CI，可以用仓库自带的命令行示例
（先装两个运行期依赖，之后就能直接跑）：

```bash
git clone https://github.com/Lee2277-t/dsh-repo-audit
cd dsh-repo-audit
npm install --no-save --no-package-lock @deepseek-ai/dsh-tools@0.2.2-rc.5 @deepseek-ai/schemastery@3
node examples/ci-audit.mjs D:/work/my-project --fail-on block
```

`--fail-on block` 时，凭据命中会以非 0 退出，可以直接当发布门禁；完整用法见
[docs/sample-report.md](docs/sample-report.md)。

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
- docs/setup.md:8  C:/Users/someone/project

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

      - name: Install the plugin's runtime peers
        working-directory: plugin
        run: npm install --no-save --no-package-lock @deepseek-ai/dsh-tools@0.2.2-rc.5 @deepseek-ai/schemastery@3

      - name: repo_audit
        run: node plugin/examples/ci-audit.mjs target --fail-on block
```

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
public remote. It flags credential-shaped strings, local absolute paths inside publishable
text, missing README / LICENSE / `.gitignore`, and files above the size limit, with the
file, line and a short sample for every hit. Hits are leads, not verdicts: regex matches
still need a human look. Install with `dsh plugin add github:Lee2277-t/dsh-repo-audit`
and call `repo_audit` / `secret_scan`. Two real scans are in
[docs/sample-report.md](docs/sample-report.md), and `examples/ci-audit.mjs` runs the same
checks as a deterministic CI gate.

## 安装

```
dsh plugin add github:Lee2277-t/dsh-repo-audit
```

## 配置

```yaml
largeFileMB: 5
maxFindings: 40
```

## 限制

- 正则匹配，不认 base64 编码后的密钥。
- 大文件按字节数判断，不看内容类型。
- 不读 git 历史，只管工作区当前文件。
- 命中不等于泄漏：示例路径、占位符、文档里的演示片段都会被列出来，需要人工确认。

## 许可

MIT。
