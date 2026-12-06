# Swiss Cheese Plugin

A Claude Code plugin providing iterative Rust software development lifecycle tooling with multi-layer defect escape reduction methodology.

## Features

- **Single Orchestrator Architect**: All coordination through one top-level agent
- **Upfront Design Review**: ALL questions asked before any work begins
- **Gate Validation by Exit Code**: Each layer validated with exit 0/1/2/3
- **Workflow-Driven Loop**: Gate → fix → re-verify orchestrated by a deterministic workflow script
- **Layer Skip with Proof**: Skip only with proven inapplicability

## Installation

```bash
# Add Anthropic marketplace
/plugin marketplace add anthropics/claude-code

# Install plugin
/plugin install swiss-cheese
```

## Quick Start

```bash
# Start with design review
/swiss-cheese "CAN-based motor controller"

# Answer all design review questions...

# Orchestrator runs 9-layer verification automatically
# Gates validate each layer by exit code
# Loop continues until ALL_GATES_PASS
```

## Commands

| Command | Description |
|---------|-------------|
| `/swiss-cheese` | Start new verification with design review |
| `/swiss-cheese:lifecycle [goal]` | Run the full 4-layer lifecycle workflow (requirements → tests → implementation → verify) |
| `/swiss-cheese:loop` | Run the gate → fix → re-verify workflow until all gates pass |
| `/swiss-cheese:design [source]` | Produce `docs/plans/tasks.toml` from requirements |
| `/swiss-cheese:gate <name>` | Run one gate, scaffolding the Makefile target if missing |
| `/swiss-cheese:verify` | Run all gates once, no fix loop |
| `/swiss-cheese:generate-reports` | Write `.swiss-cheese/reports/validation_report.json` |

`/swiss-cheese:lifecycle` and `/swiss-cheese:loop` are thin wrappers: they check preconditions,
invoke a workflow, and report its result. An active workflow run is cancellable from the task
controls — there is no separate cancel command.

## 9-Layer Swiss Cheese Model

```
┌─────────────────────────────────────────────────────────┐
│ Layer 9: Release Analysis   → Gate 9 (exit 0/1)        │
├─────────────────────────────────────────────────────────┤
│ Layer 8: Independent Review → Gate 8 (exit 0/1)        │
├─────────────────────────────────────────────────────────┤
│ Layer 7: Dynamic Analysis   → Gate 7 (exit 0/1)        │
│          Miri, Fuzz, Coverage, Timing                   │
├─────────────────────────────────────────────────────────┤
│ Layer 6: Formal Verification → Gate 6 (exit 0/1/3)     │
│          Kani, Prusti, Creusot                          │
├─────────────────────────────────────────────────────────┤
│ Layer 5: Static Analysis    → Gate 5 (exit 0/1)        │
│          Clippy, audit, deny, geiger                    │
├─────────────────────────────────────────────────────────┤
│ Layer 4: Implementation     → Gate 4 (exit 0/1)        │
│          Safe Rust, all tests pass                      │
├─────────────────────────────────────────────────────────┤
│ Layer 3: TDD Tests          → Gate 3 (exit 0/1)        │
│          Tests MUST FAIL (Red phase)                    │
├─────────────────────────────────────────────────────────┤
│ Layer 2: Architecture       → Gate 2 (exit 0/1)        │
│          Type-state, newtypes, ownership                │
├─────────────────────────────────────────────────────────┤
│ Layer 1: Requirements       → Gate 1 (exit 0/1)        │
│          Formalized FR/SR/RC/TR                         │
└─────────────────────────────────────────────────────────┘
```

## Exit Codes

| Code | Meaning | Action |
|------|---------|--------|
| 0 | PASS | Advance to next layer |
| 1 | FAIL | Route to root cause layer |
| 2 | BLOCKED | Resolve prerequisites |
| 3 | SKIP | Approved skip |

## Design Review

The Orchestrator asks ALL questions upfront:

1. **Functional**: What, inputs, outputs, timing
2. **Risk**: Failure modes, mitigations, fallback behavior
3. **Rust**: no_std, panic policy, target
4. **Verification**: Tools, coverage, timing
5. **Skips**: Pre-approved layer skips

## Workflows

Orchestration ships as Claude Code **workflows** (`workflows/*.js`), auto-loaded from the
plugin. The control flow — layer order, retry counting, when to fan out — is plain
JavaScript, so it does not depend on a model remembering the procedure. Each `agent()` call
is a fresh subagent context, which keeps the main conversation lean.

| Workflow | Phases | What it does |
|----------|--------|--------------|
| `swiss-cheese:verify-loop` | Gate → Fix → Report | Runs the four gates in layer order, stops at the first failure, dispatches a layer-specific fix subagent, re-runs **all** gates from layer 1, repeats. 3 attempts per gate, then hands back to the user with the attempt history. Generates the validation report on success. |
| `swiss-cheese:lifecycle` | Requirements → Analyze → Red → Green → Verify | Cold start: formalizes `design.toml` + `docs/plans/tasks.toml`, fans out read-only per-task analysis in parallel, writes failing tests then minimal implementations one task at a time in dependency order, then delegates to `verify-loop`. |

```
/swiss-cheese:loop
  → workflow swiss-cheese:verify-loop
      → Gate   : make validate-requirements → validate-tdd → validate-implementation → validate-verify
      → Fix    : layer-specific subagent, fresh context, gate output + prior attempt summaries
      → re-Gate: from layer 1 (a layer-3 fix can break layer 1)
      → Report : .swiss-cheese/reports/validation_report.json
```

Returned statuses: `passed`, `user_needed` (retry limit hit), `blocked` (gates not scaffolded),
`budget_exhausted`, `iteration_cap_reached`, `error`.

**Why write phases are sequential.** Parallel writers in one checkout clobber each other, and
worktree orchestration is deprecated in this plugin (design.md FR-003.1/FR-003.2). Only the
read-only analysis phase fans out; correctness of the sequence is enforced by the gate loop.

**Resuming.** A workflow run is identified by a run id; an interrupted run can be resumed and
unchanged `agent()` calls are served from cache rather than re-run.

## Layer Skip Policy

**Convenience is NOT a valid reason.**

Valid: "Pure lookup table with no arithmetic"
Invalid: "We don't have time"

## Project Structure

```
.swiss-cheese/
├── design-spec.yaml      # Complete design specification
├── state.json            # Verification state
├── reports/              # validation_report.json (gates, coverage, traceability)
├── gates/                # Gate validation results
├── artifacts/
│   ├── layer-1/          # Requirements
│   ├── layer-2/          # Architecture
│   ├── layer-3/          # Tests
│   ├── layer-4/          # Implementation (src/)
│   ├── layer-5/          # Static analysis reports
│   ├── layer-6/          # Formal verification
│   ├── layer-7/          # Dynamic analysis
│   ├── layer-8/          # Review findings
│   └── layer-9/          # Release case
└── release/              # Release package
```

Plugin layout:

```
swiss-cheese/
├── workflows/            # verify-loop.js, lifecycle.js (auto-loaded as swiss-cheese:<name>)
├── commands/             # slash commands; loop.md and lifecycle.md invoke the workflows
├── agents/               # fix subagents dispatched by the workflows
├── skills/               # design review, gate validation, Rust patterns
├── hooks/                # gate_check.py (UserPromptSubmit)
├── scripts/              # generate_reports.py
└── tests/                # pytest suite, incl. workflow meta/policy tests
```

## Hooks

- **UserPromptSubmit**: Read-only gate check against the last validation report (<100ms)
- **PostToolUse** (planned): Invalidates layers when files change
- **SessionStart** (planned): Restores state from `.swiss-cheese/state.json`

## Skills

- `design-review`: Upfront question methodology
- `gate-validation`: Exit code gate implementation
- `swiss-cheese-patterns`: Type-state, newtypes, no-panic

## Agents

- `orchestrator-architect`: Top-level coordinator
- `requirements-agent`: Layer 1
- `architecture-agent`: Layer 2
- `tdd-agent`: Layer 3
- `implementation-agent`: Layer 4
- `static-analysis-agent`: Layer 5
- `formal-verification-agent`: Layer 6
- `dynamic-analysis-agent`: Layer 7
- `review-agent`: Layer 8
- `release-agent`: Layer 9

## Disclaimer

THIS SOFTWARE IS PROVIDED AS-IS WITHOUT WARRANTY OF ANY KIND. This plugin is intended for educational and process improvement purposes only. It does not constitute certification tooling and provides no guarantee of defect escape reduction.

Users deploying software in regulated, mission-critical, or high-reliability applications bear sole responsibility for all verification, validation, and compliance activities required by applicable standards and regulatory bodies.

The authors and contributors explicitly disclaim all liability for defects, defect escapes, incidents, or damages arising from use of this tooling.

## License

MIT
