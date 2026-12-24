"""The guard ships with the standard library and nothing else."""

import ast
import sys
import tomllib
from pathlib import Path

GUARD = Path(__file__).resolve().parents[1]


def test_the_guard_has_no_dependencies() -> None:
    assert tomllib.loads((GUARD / "pyproject.toml").read_text())["project"]["dependencies"] == []
    files = sorted((GUARD / "src").rglob("*.py"))
    assert files
    for file in files:
        for node in ast.walk(ast.parse(file.read_text())):
            names = [a.name for a in node.names] if isinstance(node, ast.Import) else []
            if isinstance(node, ast.ImportFrom) and not node.level:
                names = [node.module or ""]
            for name in names:
                assert name.split(".")[0] in {*sys.stdlib_module_names, "switchyard_guard"}, f"{file.name} imports {name}"
