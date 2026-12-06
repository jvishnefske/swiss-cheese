---
description: Drive a feature through all 4 Swiss Cheese layers (requirements, TDD, implementation, verify)
arguments:
  - name: goal
    description: What to build, or a path to a requirements document
    required: false
---

You are starting a full Swiss Cheese lifecycle run.

## Step 1: Choose the right entry point

If `docs/plans/tasks.toml` already exists and the Makefile has `validate-*` targets, the
lifecycle is probably the wrong tool — the user likely wants `/swiss-cheese:loop`, which
runs only the gate/fix cycle. Say so and let them confirm before continuing.

## Step 2: Run the workflow

Call the **Workflow** tool with:

```
name: "swiss-cheese:lifecycle"
args: { "goal": "{{goal}}" }
```

This invocation is the user's explicit opt-in to multi-agent orchestration. The workflow
runs in the background and its result arrives as a task notification. Do not start writing
requirements, tests, or implementation yourself while it runs.

## Step 3: Report the result

Relay the returned object in a few lines — the user does not see the workflow's output:

- `status: blocked` at the Requirements phase means design review found unanswered
  questions. Present them and stop; design review is upfront by design.
- Otherwise report the task ids that were driven, any `tasks_deferred`, and the `verify`
  result (same statuses as `/swiss-cheese:loop`).
- Call out any step whose `command_passed` was `false` — those are known-failing layers the
  verify loop then tried to fix.

## Scope notes

- Write phases run **one task at a time**, in dependency order. Parallel writers in a
  single checkout clobber each other, and worktree orchestration is deprecated in this
  plugin (design.md FR-003.1/FR-003.2). Only the read-only analysis phase fans out.
- The task list is capped per run. If `tasks_deferred` is non-empty, re-run the workflow
  to continue.
