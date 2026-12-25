# repo-audit

[中文说明](README.md) · **English** · [Sample Report](docs/sample-report.md)

> Formerly `dsh-repo-audit` (npm package name `@lee2277/dsh-repo-audit` is preserved for compatibility; GitHub redirects the old URL automatically).

Pre-publish repository auditor (universal MCP server + zero-dependency CLI + pre-commit hook + DSH plugin) that scans a directory for leaked credentials, hardcoded local absolute paths, missing `README`/`LICENSE`/`.gitignore`, and oversized files — reporting file, line number, and snippet.

## Install & Usage

```bash
# As a DSH plugin
dsh plugin add github:Lee2277-t/repo-audit

# Standalone zero-dependency CLI / CI gate
git clone https://github.com/Lee2277-t/repo-audit
node repo-audit/examples/ci-audit.mjs /path/to/project --fail-on block

# Gitleaks-style options: staged pre-commit, redaction, baseline, entropy, custom config, SARIF 2.1.0
node repo-audit/examples/ci-audit.mjs . --staged --redact --format sarif
node repo-audit/examples/ci-audit.mjs . --write-baseline .repo-audit-baseline.json --fail-on never
node repo-audit/examples/ci-audit.mjs . --baseline .repo-audit-baseline.json --redact --entropy --fail-on block
```

Also includes `.pre-commit-hooks.yaml` and optional `.repo-audit.json` (`--config`) support for `ignorePaths`, `ignoreKinds`, and `extraSecretPatterns`. With `--fail-on block`, credential hits exit non-zero so it works directly as a publish gate.

## Use in Any Harness (Universal Stdio MCP Server)

Not limited to DSH: `bin/mcp-server.mjs` exposes `repo_audit` and `secret_scan` over zero-dependency stdio JSON-RPC 2.0 (NDJSON & `Content-Length`) for **Antigravity, Claude Code, Codex, Cursor, OpenCode, Windsurf, Cline, and DSH**:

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

## License

[MIT](LICENSE) © 2026 LeeConstantine
