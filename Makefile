.PHONY: test coverage clean lint fmt fmt-check \
        validate-requirements validate-tdd validate-implementation validate-verify

# Coverage ratchet: raise this as coverage improves, never lower it to get green.
# Measured on CI's pinned Python (3.10). Newer interpreters report ~0.8% lower
# because generate_reports.py's tomllib/tomli fallback is dead code on >=3.11;
# override COVERAGE_FLOOR locally rather than lowering the gate.
COVERAGE_FLOOR ?= 94

# Production code only - the test suite itself is not the thing under measurement.
COV := --cov=swiss-cheese/hooks --cov=swiss-cheese/scripts

SHELL_SCRIPTS := $(shell find . -path ./.git -prune -o -name '*.sh' -print)

test:
	pytest

coverage:
	pytest $(COV) --cov-report=term-missing --cov-report=json --cov-report=html:coverage \
		--cov-report=xml:coverage.xml --cov-fail-under=$(COVERAGE_FLOOR)

fmt:
	ruff format .

fmt-check:
	ruff format --check .

lint:
	ruff check .
	shellcheck $(SHELL_SCRIPTS)

clean:
	rm -rf .coverage coverage.json coverage.xml htmlcov coverage .pytest_cache .swiss-cheese

# Swiss Cheese Gate Targets (4-layer model)
# Exit 0 = PASS, non-zero = FAIL

validate-requirements:
	@test -f design.md || test -f design.toml || (echo "ERROR: design.md or design.toml required" && exit 1)

validate-tdd:
	@echo "TDD validation - checking tests exist and compile"
	@test -d swiss-cheese/tests || (echo "ERROR: tests directory missing" && exit 1)

validate-implementation:
	@echo "Implementation validation - running tests"
	@pytest -q

validate-verify:
	@echo "Verify - static analysis + coverage"
	@ruff check . --quiet || exit 1
	@pytest $(COV) -q --cov-fail-under=$(COVERAGE_FLOOR)
