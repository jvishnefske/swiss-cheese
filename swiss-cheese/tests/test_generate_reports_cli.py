"""Tests for the report generator's metric parsers, summary output and CLI."""

import json
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent / "scripts"))

import generate_reports
from generate_reports import (
    LAYERS,
    CoverageMetrics,
    LayerResult,
    ReportMeta,
    TestRunMetrics as RunMetrics,
    TraceabilityMetrics,
    ValidationReport,
    collect_coverage,
    collect_test_results,
    collect_traceability,
    get_git_hash,
    has_target,
    main,
    print_summary,
    run_make_target,
)

ALL_LAYERS_PASS = "\n".join(
    f".PHONY: {target}\n{target}:\n\t@echo ok" for _, target in LAYERS.values()
)


def plans_dir(project: Path) -> Path:
    directory = project / "docs" / "plans"
    directory.mkdir(parents=True)
    return directory


def raise_os_error(*_args, **_kwargs):
    raise OSError("spawn refused")


def raise_missing(*_args, **_kwargs):
    raise FileNotFoundError("make")


class TestSubprocessFailures:
    """Helpers degrade to a clear result when the tool can't be started."""

    def test_git_hash_empty_when_git_missing(self, tmp_path, monkeypatch):
        monkeypatch.setattr(generate_reports.subprocess, "run", raise_missing)
        assert get_git_hash(tmp_path) == ("", "")

    def test_has_target_false_when_make_fails_to_start(self, tmp_path, monkeypatch):
        monkeypatch.setattr(generate_reports.subprocess, "run", raise_os_error)
        assert has_target(tmp_path, "test") is False

    def test_run_make_target_reports_missing_make(self, tmp_path, monkeypatch):
        monkeypatch.setattr(generate_reports.subprocess, "run", raise_missing)
        assert run_make_target(tmp_path, "test") == (False, "make not found")

    def test_run_make_target_reports_os_error(self, tmp_path, monkeypatch):
        monkeypatch.setattr(generate_reports.subprocess, "run", raise_os_error)
        assert run_make_target(tmp_path, "test") == (False, "spawn refused")

    def test_run_make_target_keeps_last_2kb(self, tmp_path, monkeypatch):
        def long_output(*_args, **_kwargs):
            return subprocess.CompletedProcess([], 0, stdout="a" * 3000, stderr="Z")

        monkeypatch.setattr(generate_reports.subprocess, "run", long_output)
        passed, output = run_make_target(tmp_path, "test")
        assert passed is True
        assert len(output) == 2000
        assert output.endswith("aZ")


class TestCollectCoverageFormats:
    """coverage.json in the simple format and broken files."""

    def test_simple_format_below_threshold(self, tmp_path):
        (plans_dir(tmp_path) / "coverage.json").write_text(
            json.dumps({"line_percent": 65.44, "branch_percent": 50.06})
        )
        result = collect_coverage(tmp_path)
        assert result == CoverageMetrics(
            line_percent=65.4,
            branch_percent=50.1,
            threshold=70,
            meets_threshold=False,
        )

    def test_simple_format_at_threshold(self, tmp_path):
        (plans_dir(tmp_path) / "coverage.json").write_text(
            json.dumps({"line_percent": 70})
        )
        result = collect_coverage(tmp_path)
        assert result.meets_threshold is True
        assert result.branch_percent == pytest.approx(0.0)

    def test_invalid_json_is_ignored(self, tmp_path):
        (plans_dir(tmp_path) / "coverage.json").write_text("{not json")
        assert collect_coverage(tmp_path) is None

    def test_llvm_cov_without_data_entries_is_ignored(self, tmp_path):
        (plans_dir(tmp_path) / "coverage.json").write_text(json.dumps({"data": []}))
        assert collect_coverage(tmp_path) is None


class TestCollectTestResultsEvents:
    """cargo test JSON lines with every outcome."""

    def test_counts_each_outcome_and_skips_noise(self, tmp_path):
        events = [
            {"type": "test", "event": "ok"},
            {"type": "test", "event": "ok"},
            {"type": "test", "event": "failed"},
            {"type": "test", "event": "ignored"},
            {"type": "test", "event": "started"},
            {"type": "suite", "event": "ok"},
        ]
        lines = [json.dumps(e) for e in events] + ["", "garbage line"]
        (plans_dir(tmp_path) / "test-results.json").write_text("\n".join(lines))
        result = collect_test_results(tmp_path)
        assert result == RunMetrics(
            total=4, passed=2, failed=1, skipped=1, all_passed=False
        )

    def test_no_test_events_gives_none(self, tmp_path):
        (plans_dir(tmp_path) / "test-results.json").write_text(
            json.dumps({"type": "suite", "event": "started"}) + "\n"
        )
        assert collect_test_results(tmp_path) is None


class TestCollectTraceabilityMapping:
    """Requirement ids matched against test names in Rust and Python files."""

    def test_maps_rust_and_python_tests(self, tmp_path):
        (tmp_path / "design.toml").write_text(
            '[[requirements]]\nid = "REQ-001"\n'
            '[[requirements]]\nid = "REQ-2"\n'
            '[[requirements]]\nid = "REQ-003"\n'
            "[[requirements]]\ntitle = 'no id'\n"
        )
        rust_tests = tmp_path / "tests"
        rust_tests.mkdir()
        (rust_tests / "test_core.rs").write_text("#[test]\nfn test_req_1() {}\n")
        (tmp_path / "test_extra.py").write_text("def TEST_REQ_2():\n    pass\n")
        result = collect_traceability(tmp_path)
        assert result == TraceabilityMetrics(
            requirements_count=3,
            requirements_with_tests=2,
            coverage_percent=66.7,
            unmapped_requirements=["REQ-003"],
        )

    def test_design_without_ids_gives_none(self, tmp_path):
        (tmp_path / "design.toml").write_text('title = "no requirements"\n')
        assert collect_traceability(tmp_path) is None


def sample_report(
    status_by_layer: dict[str, str], with_metrics: bool
) -> ValidationReport:
    layers = {
        name: LayerResult(status=status, checked_at="t")
        for name, status in status_by_layer.items()
    }
    report = ValidationReport(
        meta=ReportMeta(
            git_hash="abcdef0123", git_hash_short="abcdef0", timestamp="ts"
        ),
        layers=layers,
    )
    if with_metrics:
        report.coverage = CoverageMetrics(line_percent=81.5, threshold=70)
        report.tests = RunMetrics(total=10, passed=9, failed=1)
        report.traceability = TraceabilityMetrics(
            requirements_count=4, requirements_with_tests=3
        )
    return report


class TestPrintSummary:
    """Human-readable summary."""

    def test_all_passed_with_metrics(self, capsys):
        statuses = {name: "PASS" for name, _ in LAYERS.values()}
        statuses["tdd"] = "NOT_RUN"
        statuses["verify"] = "WEIRD"
        print_summary(sample_report(statuses, with_metrics=True))
        out = capsys.readouterr().out
        assert "Git Hash: abcdef0" in out
        assert "requirements         [PASS]" in out
        assert "tdd                  [SKIP]" in out
        assert "verify               [????]" in out
        assert "Coverage: 81.5% lines (threshold: 70%)" in out
        assert "Tests: 9/10 passed" in out
        assert "Traceability: 3/4 requirements covered" in out
        assert out.rstrip().endswith("Result: ALL GATES PASSED")

    def test_failure_without_metrics(self, capsys):
        print_summary(sample_report({"implementation": "FAIL"}, with_metrics=False))
        out = capsys.readouterr().out
        assert "implementation       [FAIL]" in out
        assert "requirements" not in out
        assert "Coverage:" not in out
        assert out.rstrip().endswith("Result: VALIDATION FAILED")


class TestMain:
    """Command-line entry point."""

    def run_main(self, monkeypatch, *args: str) -> int:
        monkeypatch.setattr(sys, "argv", ["generate_reports.py", *args])
        return main()

    def test_missing_project_dir(self, tmp_path, monkeypatch, capsys):
        missing = tmp_path / "absent"
        assert self.run_main(monkeypatch, "--project-dir", str(missing)) == 1
        assert "Project directory not found" in capsys.readouterr().err

    def test_all_gates_pass_prints_summary(self, tmp_path, monkeypatch, capsys):
        (tmp_path / "Makefile").write_text(ALL_LAYERS_PASS)
        assert self.run_main(monkeypatch, "--project-dir", str(tmp_path)) == 0
        out = capsys.readouterr().out
        assert "Result: ALL GATES PASSED" in out
        report_path = tmp_path / ".swiss-cheese" / "reports" / "validation_report.json"
        assert f"Report written to: {report_path}" in out
        report = json.loads(report_path.read_text())
        assert {layer["status"] for layer in report["layers"].values()} == {"PASS"}

    def test_failing_gate_quiet_uses_env_dir(self, tmp_path, monkeypatch, capsys):
        (tmp_path / "Makefile").write_text(
            ".PHONY: validate-tdd\nvalidate-tdd:\n\t@exit 3\n"
        )
        monkeypatch.setenv("CLAUDE_PROJECT_DIR", str(tmp_path))
        assert self.run_main(monkeypatch, "-q") == 1
        assert capsys.readouterr().out == ""
        report_path = tmp_path / ".swiss-cheese" / "reports" / "validation_report.json"
        report = json.loads(report_path.read_text())
        assert report["layers"]["tdd"]["status"] == "FAIL"
        assert report["layers"]["verify"]["status"] == "NOT_RUN"
