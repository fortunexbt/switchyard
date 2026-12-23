#!/usr/bin/env bash
# Everything CI runs. Needs .venv with "guard[test]", ruff and mypy, and node 24.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

.venv/bin/ruff check guard
.venv/bin/mypy --config-file guard/pyproject.toml guard/src
.venv/bin/python -m pytest -c guard/pyproject.toml guard/tests -q
(cd frontend && npm run lint && npm test && npm run build && npm audit --audit-level=high)
scripts/scan-secrets.sh
