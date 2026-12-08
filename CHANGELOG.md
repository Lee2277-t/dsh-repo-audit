# 更新日志

## 1.1.0 — 2026-12-08

### 新增

- **行为测试** `tests/scan.test.mjs`（39 项，`node --test "tests/*.test.mjs"`）：
  在系统临时目录用 `node:fs` 造夹具仓库，覆盖干净仓库（`OK`）、含假 AWS key +
  私钥头 + 个人路径的仓库（`BLOCK`）、文档缺失（`NEEDS-WORK`）、大文件阈值、
  `--fail-on block|needs-work|never` 的退出码、`--json` 字段完整性，以及每条规则
  的命中/不误报夹具。不需要 `npm install`、不联网。
- 规则扩容：
  - 新增 `中文用户目录`：`C:\Users\王小明\...` 单独归类，和 `C:\Users\someone` 区分；
  - 中文脱敏写法不再误报：`C:\Users\用户名\...`、`C:\Users\***\...`、`C:\Users\xxx\...`、
    `C:\Users\张三\...`；
  - Slack 应用级 token `xapp-1-...`、Stripe 密钥 `sk_live_/rk_test_...`；
  - 私钥 PEM 头扩到 `DSA` / `ENCRYPTED`，并支持 `PGP PRIVATE KEY BLOCK`；
    `PUBLIC KEY` / `CERTIFICATE` 仍然不算。
- 报告里每条本机路径线索都带上规则名（如 `中文用户目录`），不用翻文档猜是哪条规则命中的。

### 改进

- 扫描引擎拆到 [`lib/scan.js`](lib/scan.js)、工具定义拆到 [`lib/tools.js`](lib/tools.js)：
  插件、命令行示例与测试跑的是同一份实现。
- `examples/ci-audit.mjs` **不再需要安装 DSH 运行期依赖**：clone 下来直接
  `node examples/ci-audit.mjs <path>` 就能跑。README / 样例报告里的 `npm install`
  步骤已删除。
- 修掉两个误报：`C:/Windows/Fonts/...`（正斜杠写法）与 `C:\Program Files\...`
  会被当成「本机路径线索」报出来。
- CI 增加 `node --test "tests/*.test.mjs"` 步骤。

### 兼容性

- `repo_audit` / `secret_scan` 的入参、输出结构与退出码不变；`package.json` 的 `files`
  补上了 `lib`（1.1.0 之前从 npm 安装会缺文件）。

## 1.0.0 — 2026-11-21

首个版本：`repo_audit`（凭据、本机路径、文档缺口、大文件，带判定）与
`secret_scan`（JSON 凭据扫描），外加 `examples/ci-audit.mjs` 命令行门禁。
