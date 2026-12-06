# Swiss Cheese Plugin Design Specification

## Purpose

Claude Code plugin implementing the Swiss Cheese Model for iterative Rust development lifecycle with multi-layer defect escape reduction methodology.

## Architecture Overview

The plugin follows a **layered verification architecture** where each layer acts as a defect filter:

```
/swiss-cheese:lifecycle                /swiss-cheese:loop
         |                                      |
         v                                      v
+--------------------------+        +--------------------------+
| workflow                 |        | workflow                 |
| swiss-cheese:lifecycle   |------->| swiss-cheese:verify-loop |
| Requirements -> Red ->   |        | Gate -> Fix -> re-Gate   |
| Green (per task, in dep  |        | (all gates from layer 1  |
| order)                   |        |  every iteration)        |
+--------------------------+        +--------------------------+
                                               |
                          +--------------------+--------------------+
                          v                                         v
            make validate-{requirements,tdd,                fix subagent per
            implementation,verify}                          failing layer
            exit 0=PASS 1=FAIL 2=BLOCKED 3=SKIP             (3 attempts max)
                          |
                          v
            .swiss-cheese/reports/validation_report.json
```

### Core Components

1. **Workflows** (`workflows/*.js`): deterministic orchestration of the layer sequence and the
   gate/fix loop — `swiss-cheese:verify-loop` and `swiss-cheese:lifecycle`
2. **Orchestrator Architect**: agent used for conversational, non-workflow runs
3. **Gate Validators**: exit code-based validation for each layer (`make validate-*`)
4. **Fix Subagents**: one layer-specific agent per failing gate, fresh context per attempt
5. **Hooks**: session lifecycle, subagent coordination, gate verification

### Data Flow

- Gate state and attempt history live in the workflow run (resumable by run id)
- Validation report written to `.swiss-cheese/reports/validation_report.json`
- Task specification in `docs/plans/tasks.toml`, requirements in `design.toml`

## MVP Functional Requirements

### FR-001: Session State Management
- [x] **FR-001.1**: SessionStart hook loads existing state from `.swiss-cheese/state.json`
- [x] **FR-001.2**: SessionStart hook displays paused loop status if present
- [x] **FR-001.3**: State transitions are immutable (new JSON written, not mutated in place)

### FR-002: Task Specification Parsing
- [x] **FR-002.1**: Parse TOML task specifications with version validation
- [x] **FR-002.2**: Validate task dependencies reference existing tasks
- [x] **FR-002.3**: Detect dependency cycles via topological sort
- [x] **FR-002.4**: Return ready tasks (pending with all deps complete)

### ~~FR-003: Git Worktree Management~~ (DEPRECATED)
- ~~**FR-003.1**: Detect if current directory is a worktree~~ — removed, worktree orchestration out of scope
- ~~**FR-003.2**: Get worktree branch name from git~~ — removed, worktree orchestration out of scope
- [x] **FR-003.3**: Determine main branch (main or master fallback)
- [x] **FR-003.4**: Check if branch is in linear history of main

### FR-004: Gate Verification
- [x] **FR-004.1**: Run `make verify` in project directory
- [x] **FR-004.2**: Return success/failure with captured output
- [x] **FR-004.3**: Handle missing Makefile gracefully

### FR-005: Subagent Stop Coordination
- [ ] **FR-005.1**: SubagentStop hook detects task completion
- ~~**FR-005.2**: Hook triggers worktree cleanup when branch merged to main~~ — DEPRECATED, worktree orchestration out of scope
- [ ] **FR-005.3**: Hook updates task status in spec file

### FR-006: Loop Control (implemented as a workflow)
- [x] **FR-006.1**: `/swiss-cheese:loop` starts the iterative verification loop by invoking the `swiss-cheese:verify-loop` workflow
- [x] **FR-006.2**: Loop state (per-gate attempt counts + terse attempt history) lives in the workflow run, not a state file — a run is resumable by run id
- ~~**FR-006.3**: Stop hook blocks exit during active loop~~ — not needed: the workflow runs to completion as a background task
- [x] **FR-006.4**: An active loop is cancellable via the workflow task controls (TaskStop), replacing `/swiss-cheese:cancel`
- [x] **FR-006.5**: Gates re-run from layer 1 every iteration (a layer-N fix can break layer N-1)
- [x] **FR-006.6**: Retry limit of 3 attempts per gate, then the loop returns `user_needed` with the attempt history

### FR-007: Validation Reports
- [x] **FR-007.1**: Gate check hook reads `.swiss-cheese/reports/validation_report.json`
- [x] **FR-007.2**: Gate check compares report git hash vs current HEAD for staleness
- [x] **FR-007.3**: Gate check completes in <100ms (read-only, no subprocess)
- [x] **FR-007.4**: `/swiss-cheese:generate-reports` runs all layer gates
- [x] **FR-007.5**: Report includes layer status, coverage, tests, traceability metrics
- [x] **FR-007.6**: Report embeds git hash for staleness detection

### FR-008: Workflow Orchestration
- [x] **FR-008.1**: Plugin ships `workflows/verify-loop.js` and `workflows/lifecycle.js`, auto-loaded from the plugin's `workflows/` directory
- [x] **FR-008.2**: Each workflow declares a literal `meta` block with `name`, `description`, `whenToUse`, and `phases`
- [x] **FR-008.3**: `meta.name` matches the filename stem, so the workflow resolves as `swiss-cheese:<name>`
- [x] **FR-008.4**: Every `phase()` call maps to a declared `meta.phases` entry (and vice versa)
- [x] **FR-008.5**: Workflow scripts avoid runtime-forbidden APIs (`Date.now`, `Math.random`, `new Date()`, module imports)
- [x] **FR-008.6**: Fix dispatch falls back to a general-purpose agent when a plugin agent type cannot be resolved
- [x] **FR-008.7**: Write phases are sequential; only read-only analysis fans out (no parallel writers in one checkout)

## Test Coverage Requirements

| Component | Target Coverage |
|-----------|----------------|
| session_start.py | 80% |
| subagent_stop.py | 80% |
| verify_gate.py | 80% |
| Overall | 75% |

## Verification Traceability

| Requirement | Test File | Test Class/Method |
|-------------|-----------|-------------------|
| FR-002.1 | test_hooks.py | TestParseSpec.test_parse_valid_toml |
| FR-002.2 | test_hooks.py | TestTaskSpec.test_invalid_dep_reference_fails |
| FR-002.3 | test_hooks.py | TestTopologicalSort.test_cycle_detected |
| FR-002.4 | test_hooks.py | TestGetReadyTasks.* |
| ~~FR-003.1~~ | ~~test_hooks.py~~ | ~~DEPRECATED~~ |
| ~~FR-003.2~~ | ~~test_hooks.py~~ | ~~DEPRECATED~~ |
| FR-003.3 | test_hooks.py | TestSubagentStopHelpers.test_get_main_branch_* |
| FR-003.4 | test_hooks.py | TestSubagentStopHelpers.test_branch_*_history_* |
| FR-004.1 | test_hooks.py | TestVerifyGate.test_run_verify_success |
| FR-004.2 | test_hooks.py | TestVerifyGate.test_run_verify_failure |
| FR-004.3 | test_hooks.py | TestVerifyGate.test_run_verify_no_make |
| FR-001.1 | test_hooks.py | TestLoadSaveState.test_load_state_* |
| FR-001.2 | test_hooks.py | TestFormatLoopStatus.* |
| FR-001.3 | test_hooks.py | TestLoadSaveState.test_save_state_* |
| FR-007.1 | test_hooks.py | TestReadReport.* |
| FR-007.2 | test_hooks.py | TestCheckStaleness.* |
| FR-007.3 | test_hooks.py | TestMainReadOnly.* |
| FR-007.4 | test_generate_reports.py | TestRunLayerGates.* |
| FR-007.5 | test_generate_reports.py | TestCollectMetrics.* |
| FR-007.6 | test_generate_reports.py | TestGenerateReport.test_git_hash_embedded |
| FR-006.1 | test_workflows.py | TestWorkflowsExist.test_expected_workflows_present |
| FR-006.5 | test_workflows.py | TestVerifyLoopPolicy.test_all_four_gates_in_layer_order |
| FR-006.6 | test_workflows.py | TestVerifyLoopPolicy.test_retry_limit_is_three |
| FR-008.1 | test_workflows.py | TestWorkflowsExist.* |
| FR-008.2 | test_workflows.py | TestWorkflowMeta.test_has_meta_export, test_description_is_non_empty, test_declares_phases |
| FR-008.3 | test_workflows.py | TestWorkflowMeta.test_name_matches_filename |
| FR-008.4 | test_workflows.py | TestWorkflowMeta.test_phase_calls_match_meta, test_meta_phases_are_used |
| FR-008.5 | test_workflows.py | TestWorkflowMeta.test_no_forbidden_runtime_apis |
