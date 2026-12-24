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
```

With `--fail-on block`, credential hits exit non-zero so it works directly as a publish gate.

## License

[MIT](LICENSE) © 2026 LeeConstantine
