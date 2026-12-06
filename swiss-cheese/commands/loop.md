---
description: Run the gate -> fix -> re-verify loop until all 4 gates pass
---

You are starting the Swiss Cheese verification loop.

## Step 1: Precondition check

```bash
test -f Makefile && make -n validate-requirements >/dev/null 2>&1 && echo "gates ok"
test -f docs/plans/tasks.toml && echo "tasks ok"
```

- No Makefile gate targets: tell the user to run `/swiss-cheese:gate requirements` first, and stop.
- No `docs/plans/tasks.toml`: tell the user to run `/swiss-cheese:design` first, and stop.

Do not scaffold either file from this command — those commands own that.

## Step 2: Run the workflow

Call the **Workflow** tool with:

```
name: "swiss-cheese:verify-loop"
```

This invocation is the user's explicit opt-in to multi-agent orchestration — running it
here is expected, not something to ask about again. The workflow runs in the background;
its result arrives as a task notification. Do not run the gates yourself in the meantime,
and do not call the workflow a second time while one is in flight.

## Step 3: Report the result

The workflow returns a `status`. Relay it in a few lines — the user does not see the
workflow's own output.

| `status` | What to tell the user |
|---|---|
| `passed` | Which gates passed, how many iterations it took, and the report path. |
| `user_needed` | The failing gate, the gate output, and the attempt history. Ask how to proceed: change the requirement, change the gate, or fix it by hand. |
| `blocked` | The blocking reason and the command that fixes it. |
| `budget_exhausted` | Where it stopped and what is left to do. |
| `iteration_cap_reached` | The attempt history, and that the loop did not converge. |
| `error` | What failed, and suggest running `make verify` directly to see raw gate output. |

Never report `passed` unless the workflow said so.

## Notes

- The workflow re-runs **all** gates from layer 1 every iteration: a fix at layer 3 can
  break layer 1, so resuming mid-sequence would hide regressions.
- Each fix attempt runs in a fresh subagent context with the gate output plus terse
  summaries of prior attempts. The retry limit is 3 attempts per gate.
