"""Unit tests for swiss-cheese plugin workflow scripts.

Claude Code loads every ``.js`` file in a plugin's ``workflows/`` directory and
parses its ``export const meta`` block as a *literal* AST. A workflow with a
malformed meta block is skipped silently at load time, so these tests assert the
contract the loader enforces:

* ``meta.name`` and ``meta.description`` are non-empty strings
* ``meta.name`` matches the filename stem (the workflow is addressed as
  ``swiss-cheese:<name>``)
* every ``phase('X')`` call has a matching ``meta.phases[].title``
* the script avoids APIs the workflow runtime forbids (``Date.now``,
  ``Math.random``, ``new Date()``, module imports) which would throw at runtime
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

WORKFLOWS_DIR = Path(__file__).parent.parent / "workflows"

# Runtime bans these: they would break workflow resume (non-determinism) or
# have no implementation in the sandboxed script context.
FORBIDDEN_PATTERNS = [
    r"\bDate\.now\s*\(",
    r"\bMath\.random\s*\(",
    r"\bnew\s+Date\s*\(\s*\)",
    r"\brequire\s*\(",
    r"^\s*import\s",
]


def workflow_files() -> list[Path]:
    """All workflow scripts shipped by the plugin."""
    if not WORKFLOWS_DIR.is_dir():
        return []
    return sorted(WORKFLOWS_DIR.glob("*.js"))


def extract_meta_source(text: str) -> str:
    """Return the source of the ``export const meta = {...}`` object literal."""
    marker = "export const meta"
    start = text.index(marker)
    brace = text.index("{", start)
    depth = 0
    for index in range(brace, len(text)):
        char = text[index]
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return text[brace : index + 1]
    raise AssertionError("unbalanced braces in meta block")


def quoted_value(meta_src: str, key: str) -> str | None:
    """Value of a single-quoted ``key: 'value'`` pair at any nesting depth."""
    match = re.search(rf"\b{key}:\s*'((?:[^'\\]|\\.)*)'", meta_src)
    return match.group(1) if match else None


def phase_titles(meta_src: str) -> list[str]:
    """Titles declared in ``meta.phases``."""
    phases_match = re.search(r"\bphases:\s*\[", meta_src)
    if not phases_match:
        return []
    return re.findall(r"\btitle:\s*'((?:[^'\\]|\\.)*)'", meta_src[phases_match.end() :])


def phase_calls(text: str) -> list[str]:
    """Titles passed to ``phase('X')`` in the script body."""
    return re.findall(r"\bphase\(\s*'((?:[^'\\]|\\.)*)'\s*\)", text)


class TestWorkflowsExist:
    """The plugin ships at least the loop and lifecycle workflows."""

    def test_workflows_dir_exists(self):
        assert WORKFLOWS_DIR.is_dir(), "plugin must ship a workflows/ directory"

    def test_expected_workflows_present(self):
        names = {path.stem for path in workflow_files()}
        assert {"verify-loop", "lifecycle"} <= names

    def test_only_js_files(self):
        """Non-.js files in workflows/ are ignored by the loader."""
        extras = [
            p.name for p in WORKFLOWS_DIR.iterdir() if p.is_file() and p.suffix != ".js"
        ]
        assert extras == [], f"loader ignores non-.js files: {extras}"


@pytest.mark.parametrize("path", workflow_files(), ids=lambda p: p.stem)
class TestWorkflowMeta:
    """Each workflow's meta block satisfies the loader's schema."""

    def test_has_meta_export(self, path: Path):
        assert "export const meta" in path.read_text()

    def test_name_is_non_empty(self, path: Path):
        name = quoted_value(extract_meta_source(path.read_text()), "name")
        assert name, "meta.name must be a non-empty string"

    def test_name_matches_filename(self, path: Path):
        name = quoted_value(extract_meta_source(path.read_text()), "name")
        assert name == path.stem, (
            f"meta.name {name!r} must match filename stem {path.stem!r}"
        )

    def test_description_is_non_empty(self, path: Path):
        description = quoted_value(extract_meta_source(path.read_text()), "description")
        assert description, "meta.description must be a non-empty string"

    def test_declares_phases(self, path: Path):
        assert phase_titles(extract_meta_source(path.read_text())), (
            "meta.phases must be non-empty"
        )

    def test_phase_calls_match_meta(self, path: Path):
        """A phase() call with no meta entry gets its own ungrouped progress box."""
        text = path.read_text()
        declared = set(phase_titles(extract_meta_source(text)))
        called = set(phase_calls(text))
        assert called <= declared, (
            f"phase() titles missing from meta.phases: {sorted(called - declared)}"
        )

    def test_meta_phases_are_used(self, path: Path):
        """A declared phase with no phase() call is dead metadata."""
        text = path.read_text()
        declared = set(phase_titles(extract_meta_source(text)))
        called = set(phase_calls(text))
        assert declared <= called, (
            f"meta.phases never entered: {sorted(declared - called)}"
        )

    def test_no_forbidden_runtime_apis(self, path: Path):
        text = path.read_text()
        hits = [
            pattern
            for pattern in FORBIDDEN_PATTERNS
            if re.search(pattern, text, re.MULTILINE)
        ]
        assert hits == [], f"workflow uses APIs unavailable in the runtime: {hits}"


class TestVerifyLoopPolicy:
    """The verify-loop script encodes the FR-006 gate and retry policy."""

    @property
    def source(self) -> str:
        return (WORKFLOWS_DIR / "verify-loop.js").read_text()

    def test_retry_limit_is_three(self):
        """FR-006.6: 3 fix attempts per gate before handing back to the user."""
        match = re.search(r"const MAX_ATTEMPTS_PER_GATE\s*=\s*(\d+)", self.source)
        assert match, "verify-loop must declare MAX_ATTEMPTS_PER_GATE"
        assert int(match.group(1)) == 3

    def test_all_four_gates_in_layer_order(self):
        """FR-006.5: all four gates are declared, layer 1 first."""
        gates = re.findall(
            r"\{\s*layer:\s*(\d+),\s*name:\s*'([a-z-]+)',\s*target:\s*'([a-z-]+)'",
            self.source,
        )
        assert [int(layer) for layer, _, _ in gates] == [1, 2, 3, 4]
        assert [name for _, name, _ in gates] == [
            "requirements",
            "tdd",
            "implementation",
            "verify",
        ]
        assert [target for _, _, target in gates] == [
            "validate-requirements",
            "validate-tdd",
            "validate-implementation",
            "validate-verify",
        ]

    def test_iteration_cap_is_derived_not_magic(self):
        """The loop bounds total iterations, not just per-gate attempts."""
        assert re.search(
            r"const MAX_ITERATIONS\s*=\s*GATES\.length\s*\*\s*MAX_ATTEMPTS_PER_GATE",
            self.source,
        )

    def test_returns_user_needed_status(self):
        """The retry-limit exit path is the status /swiss-cheese:loop reports on."""
        assert "'user_needed'" in self.source
