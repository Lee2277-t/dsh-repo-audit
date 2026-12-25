# dsh-repo-audit

[中文说明](README.md) · **English** · [Sample Report](docs/sample-report.md)

Pre-publish repository auditor (DSH plugin + zero-dependency CLI) that scans a directory for leaked credentials, hardcoded local absolute paths, missing `README`/`LICENSE`/`.gitignore`, and oversized files — reporting file, line number, and snippet.

## Install & Usage

```bash
# As a DSH plugin
dsh plugin add github:Lee2277-t/dsh-repo-audit

# Standalone zero-dependency CLI / CI gate
git clone https://github.com/Lee2277-t/dsh-repo-audit
node dsh-repo-audit/examples/ci-audit.mjs /path/to/project --fail-on block

# Gitleaks-style options: staged pre-commit, redaction, baseline, SARIF 2.1.0
node dsh-repo-audit/examples/ci-audit.mjs . --staged --redact --format sarif
node dsh-repo-audit/examples/ci-audit.mjs . --write-baseline .repo-audit-baseline.json --fail-on never
node dsh-repo-audit/examples/ci-audit.mjs . --baseline .repo-audit-baseline.json --redact --fail-on block
```

Also includes `.pre-commit-hooks.yaml` for direct `pre-commit` integration. With `--fail-on block`, credential hits exit non-zero so it works directly as a publish gate.

## License

[MIT](LICENSE) © 2026 LeeConstantine
