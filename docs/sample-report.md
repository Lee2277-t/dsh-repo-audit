# 样例报告

两次真实扫描，都是公开仓库，可以直接 clone 后复现：

1. [`Lee2277-t/github-publish-playbook`](https://github.com/Lee2277-t/github-publish-playbook) ——
   一份关于「发布前怎么清理仓库」的指南，被 `repo_audit` 判成 **BLOCK**；
2. [`Lee2277-t/dsh-miniapp-audit`](https://github.com/Lee2277-t/dsh-miniapp-audit) ——
   一个干净的插件仓库，**OK**，没有线索。

下面所有输出都来自真实运行，只把本机绝对路径换成了 `<clone>` / `<repo>`。

## 复现

```bash
git clone --depth 1 https://github.com/Lee2277-t/github-publish-playbook /tmp/github-publish-playbook
git clone --depth 1 https://github.com/Lee2277-t/dsh-miniapp-audit /tmp/dsh-miniapp-audit
git clone --depth 1 https://github.com/Lee2277-t/dsh-repo-audit /tmp/dsh-repo-audit

# 1.1.0 起命令行示例不依赖 DSH 运行时，不需要 npm install
node /tmp/dsh-repo-audit/examples/ci-audit.mjs /tmp/github-publish-playbook --fail-on block
node /tmp/dsh-repo-audit/examples/ci-audit.mjs /tmp/dsh-miniapp-audit
```

在 DSH 里等价于依次调用 `repo_audit({ path: "..." })`；`examples/ci-audit.mjs` 只是把
同一个扫描引擎接到命令行上（`lib/scan.js`），`--fail-on block` 时 `BLOCK` 会以退出码 1
结束，适合 CI。

> `github-publish-playbook` 扫描的是 `d87bc74`；`dsh-miniapp-audit` 扫描的是 1.1.0 发布提交。

## 场景 1：发布前被拦下来（`github-publish-playbook`）

```text
repo_audit <clone>/github-publish-playbook
9 files scanned · verdict: BLOCK

## credentials (2)
- AWS access key  docs/troubleshooting.md:519
    ext <(echo 'literal:AKIAIOSFODNN7EXAMPLE==>REMOVED') git pus
- AWS access key  README.md:772
    ext <(echo 'literal:AKIAIOSFODNN7EXAMPLE==>REMOVED') # 或删掉某

## local paths in publishable text (3)
- README.md:292  盘符绝对路径（反斜杠）  20,}' \ 'C:\\Users' 'D:\\'; do echo
- scripts/publish.ps1:45  盘符绝对路径（反斜杠）  'C盘用户路径' = 'C:\\Users' '绝对路径'
- scripts/publish.sh:123  盘符绝对路径（反斜杠）  ME_PAT" "C盘用户目录|C:\\\\Users" "绝对路径|[A-Za-z]

## docs (complete)
- README: yes
- LICENSE: yes
- .gitignore: yes

## large files (0, >= 5 MB)
- none

> BLOCK: 命中凭据特征。这些文件在删除或改为占位符之前不要公开。
> 命中不等于泄漏——逐条看 sample，确认是真凭据还是示例/正则。
```

**怎么读：**

- 两条凭据命中来自同一段文档示例：`AKIAIOSFODNN7EXAMPLE` 是 AWS 官方文档里的占位 key，
  不是真凭据。工具无法区分「示例」和「真泄漏」，所以先 `BLOCK`、再让人看 sample——
  这正是设计意图：**宁可多拦一次，也不要漏一条真 key**。
- 三条路径线索全部来自「清理脚本里怎么匹配本机路径」的示例正则和命令（`C:\Users` 是
  它们要匹配的模式文本），不是真实泄漏。1.1.0 起 `C:/Windows/Fonts/...` 这类系统目录
  不再上报（1.0.0 会报），所以这里从五条降到三条。
- 每条线索都带规则名（`盘符绝对路径（反斜杠）`），能直接看出是哪条规则命中的；
  真实项目里命中的会是 `C:/Users/<你的用户名>/...`，那才是需要处理的本机路径。
- `BLOCK` 是发布门禁的输入，不是终审判决：确认占位符后可以改成注释或删除，再重新扫。

按 CI 门禁跑时（`--fail-on block`）：

```text
$ node examples/ci-audit.mjs /tmp/github-publish-playbook --fail-on block
…（同上输出）
$ echo $?
1
```

## 场景 2：干净仓库直接过（`dsh-miniapp-audit`）

```text
repo_audit <repo>
53 files scanned · verdict: OK

## credentials (0)
- none matched

## local paths in publishable text (0)
- none

## docs (complete)
- README: yes
- LICENSE: yes
- .gitignore: yes

## large files (0, >= 5 MB)
- none
```

```text
$ node examples/ci-audit.mjs /tmp/dsh-miniapp-audit
…（同上输出）
$ echo $?
0
```

**怎么读：** 干净仓库应该是这种输出：0 条线索、文档齐全、没有超阈值文件。
把它放进 CI 后，`--fail-on block` 这条命令就是「PR 里出现凭据就挂」的硬门禁；
`NEEDS-WORK`（文档缺失）默认不阻断发布，但会在报告里提醒。

> 反过来，拿 `repo_audit` 扫 `dsh-repo-audit` 自己会命中 `tests/scan.test.mjs` 里的
> 假凭据夹具——那是测试用的字符串，不是泄漏。带安全测试的仓库都会这样，看 sample 就能分辨。

## 场景 3：`secret_scan` 的 JSON（适合直接进 CI）

```text
secret_scan({ path: "<clone>/github-publish-playbook" })
```

```json
{
  "path": "<clone>/github-publish-playbook",
  "filesScanned": 9,
  "findings": 2,
  "hits": [
    {
      "kind": "AWS access key",
      "file": "docs/troubleshooting.md",
      "line": 519,
      "sample": "ext <(echo 'literal:AKIAIOSFODNN7EXAMPLE==>REMOVED') git pus"
    },
    {
      "kind": "AWS access key",
      "file": "README.md",
      "line": 772,
      "sample": "ext <(echo 'literal:AKIAIOSFODNN7EXAMPLE==>REMOVED') # 或删掉某"
    }
  ]
}
```

`secret_scan` 是 `repo_audit` 的凭据子集：只认凭据、返回 JSON，适合自定义阈值和
分支保护规则。`examples/ci-audit.mjs --json` 也会把同样的结果连同 `verdict` 一起输出。

## 限制（这份报告同样适用）

- 正则命中不是泄漏判定：示例占位符、文档片段、正则源码都会命中。
- 只扫工作区当前文件，不读 git 历史；已经进过历史的密钥仍然需要 `git filter-repo` 处理。
- 路径线索只覆盖常见的 Windows / Unix 用户目录与盘符路径，不解析符号链接目标。
- 中文用户目录（`C:\Users\王小明\...`）单独归类；`用户名` / `***` / `xxx` / `张三`
  这类脱敏写法不上报（见 README 的「检查项」）。
