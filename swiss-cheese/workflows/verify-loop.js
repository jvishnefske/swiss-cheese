export const meta = {
  name: 'verify-loop',
  title: 'Swiss Cheese verify loop',
  description: 'Run the 4 Swiss Cheese gates in layer order, dispatch a layer-specific fix subagent on the first failure, and retry until every gate passes or the retry limit is reached.',
  whenToUse: 'Use once docs/plans/tasks.toml and the Makefile validate-* targets exist (scaffolded by /swiss-cheese:design and /swiss-cheese:gate). Drives the gate -> fix -> re-verify cycle to completion without manual steps.',
  phases: [
    { title: 'Gate', detail: 'run make validate-* in layer order, stop at the first failure' },
    { title: 'Fix', detail: 'one layer-specific subagent per failing gate, fresh context each attempt' },
    { title: 'Report', detail: 'generate the validation report once all gates pass' },
  ],
}

// Layer order is load-bearing: a fix at layer N can break layer N-1, so every
// iteration re-runs the whole sequence from layer 1 rather than resuming.
const GATES = [
  { layer: 1, name: 'requirements', target: 'validate-requirements', agentType: 'swiss-cheese:requirements-agent' },
  { layer: 2, name: 'tdd', target: 'validate-tdd', agentType: 'swiss-cheese:tdd-agent' },
  { layer: 3, name: 'implementation', target: 'validate-implementation', agentType: 'swiss-cheese:implementation-agent' },
  { layer: 4, name: 'verify', target: 'validate-verify', agentType: 'swiss-cheese:implementation-agent' },
]

// 3 attempts per gate, matching the retry policy in design.md FR-006.
const MAX_ATTEMPTS_PER_GATE = 3
const MAX_ITERATIONS = GATES.length * MAX_ATTEMPTS_PER_GATE
// Stop starting new fix rounds when less than this remains of a token target.
const BUDGET_FLOOR = 40000
// Gate output carried into a fix prompt, in characters.
const OUTPUT_BUDGET = 2000

const GATE_SCHEMA = {
  type: 'object',
  properties: {
    all_passed: { type: 'boolean', description: 'true only if every gate exited 0' },
    failed_gate: {
      type: 'string',
      description: 'name of the first gate that failed, or empty string when all_passed is true',
    },
    failed_output: {
      type: 'string',
      description: 'combined stdout+stderr of the failing gate, truncated to the most diagnostic ' + OUTPUT_BUDGET + ' characters',
    },
    results: {
      type: 'array',
      description: 'one entry per gate that was run, in the order run',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          status: { type: 'string', description: 'PASS, FAIL, or NOT_RUN' },
        },
        required: ['name', 'status'],
        additionalProperties: false,
      },
    },
    blocked: {
      type: 'boolean',
      description: 'true if the gates could not be run at all (no Makefile, missing validate-* target)',
    },
    blocked_reason: { type: 'string', description: 'empty string unless blocked is true' },
  },
  required: ['all_passed', 'failed_gate', 'failed_output', 'results', 'blocked', 'blocked_reason'],
  additionalProperties: false,
}

const FIX_SCHEMA = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: 'one sentence naming what was changed, specific enough to be useful to the next attempt',
    },
    files_changed: { type: 'array', items: { type: 'string' } },
    believed_fixed: {
      type: 'boolean',
      description: 'true if the gate command was re-run locally and passed',
    },
  },
  required: ['summary', 'files_changed', 'believed_fixed'],
  additionalProperties: false,
}

const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    report_written: { type: 'boolean' },
    report_path: { type: 'string' },
    summary: { type: 'string', description: 'one or two sentences on gate status, coverage, and test counts' },
  },
  required: ['report_written', 'report_path', 'summary'],
  additionalProperties: false,
}

function gatePrompt() {
  return [
    'Run the Swiss Cheese verification gates in this exact order, stopping at the first failure:',
    GATES.map((g) => '  ' + g.layer + '. make ' + g.target).join('\n'),
    '',
    'Rules:',
    '- Run each target from the project root with `make <target>`. Capture stdout and stderr.',
    '- A gate passes only on exit code 0. Stop at the first non-zero exit; do not run later gates.',
    '- Do NOT edit any file, and do NOT try to fix anything. This is a read-only measurement step.',
    '- If there is no Makefile, or the first target does not exist, set blocked=true with a one-line reason',
    '  and leave results empty.',
    '- For the failing gate, put the most diagnostic ' + OUTPUT_BUDGET + ' characters of its output in failed_output',
    '  (prefer the actual error lines over build chatter).',
  ].join('\n')
}

function fixPrompt(gate, gateOutput, attempt, priorAttempts) {
  const lines = [
    'Swiss Cheese layer ' + gate.layer + ' (' + gate.name + ') gate is failing. Fix it.',
    '',
    'Gate command: make ' + gate.target,
    'Attempt ' + attempt + ' of ' + MAX_ATTEMPTS_PER_GATE + '.',
    '',
    'Gate output:',
    '```',
    gateOutput || '(no output captured)',
    '```',
  ]
  if (priorAttempts.length > 0) {
    lines.push(
      '',
      'Prior attempts on this gate did NOT fix it. Do not repeat them:',
      priorAttempts.map((s, i) => '  ' + (i + 1) + '. ' + s).join('\n'),
    )
  }
  lines.push(
    '',
    'Constraints:',
    '- Make the smallest change that makes `make ' + gate.target + '` exit 0.',
    '- Do not weaken or delete tests, assertions, or lint configuration to make the gate pass.',
    '- Do not refactor code unrelated to this failure.',
    '- Re-run `make ' + gate.target + '` yourself before finishing, and report honestly whether it passed.',
  )
  return lines.join('\n')
}

function reportPrompt() {
  return [
    'All Swiss Cheese gates are passing. Generate the validation report.',
    '',
    'Run the plugin report generator if it is available:',
    '  python3 "$CLAUDE_PLUGIN_ROOT/scripts/generate_reports.py" --project-dir "$CLAUDE_PROJECT_DIR"',
    'If CLAUDE_PLUGIN_ROOT is not set, locate generate_reports.py under the installed swiss-cheese plugin.',
    'If the generator cannot be found, fall back to `make verify` and report what it printed.',
    '',
    'Report the written path and a short status summary. Do not change any source file.',
  ].join('\n')
}

function hasBudget() {
  if (!budget.total) return true
  return budget.remaining() > BUDGET_FLOOR
}

async function runFix(gate, gateOutput, attempt, priorAttempts) {
  const prompt = fixPrompt(gate, gateOutput, attempt, priorAttempts)
  const opts = {
    label: 'fix:' + gate.name + '#' + attempt,
    phase: 'Fix',
    schema: FIX_SCHEMA,
    agentType: gate.agentType,
  }
  try {
    const fix = await agent(prompt, opts)
    if (fix) return fix
  } catch (err) {
    log('Agent type ' + gate.agentType + ' unavailable (' + err + '); retrying with a general-purpose agent.')
  }
  // Fall back to the default workflow agent so a missing/renamed plugin agent
  // degrades the loop instead of killing it.
  return await agent(prompt, {
    label: 'fix:' + gate.name + '#' + attempt + ':fallback',
    phase: 'Fix',
    schema: FIX_SCHEMA,
  })
}

const attempts = {}
const history = {}
for (const gate of GATES) {
  attempts[gate.name] = 0
  history[gate.name] = []
}

let iteration = 0
let lastGateRun = null

while (iteration < MAX_ITERATIONS) {
  iteration++

  phase('Gate')
  const gateRun = await agent(gatePrompt(), {
    label: 'gates:iter-' + iteration,
    phase: 'Gate',
    schema: GATE_SCHEMA,
    effort: 'low',
  })

  if (!gateRun) {
    return {
      status: 'error',
      iteration,
      message: 'Gate runner returned no result; the loop cannot tell gate state. Run `make verify` by hand.',
      history,
    }
  }
  lastGateRun = gateRun

  if (gateRun.blocked) {
    return {
      status: 'blocked',
      iteration,
      message: gateRun.blocked_reason,
      next_step: 'Run /swiss-cheese:gate <name> to scaffold the Makefile gate targets, then re-run this workflow.',
      history,
    }
  }

  if (gateRun.all_passed) {
    log('All ' + GATES.length + ' gates passed on iteration ' + iteration + '.')
    phase('Report')
    const report = await agent(reportPrompt(), {
      label: 'generate-reports',
      phase: 'Report',
      schema: REPORT_SCHEMA,
      effort: 'low',
    })
    return {
      status: 'passed',
      iterations: iteration,
      gates: gateRun.results,
      report: report || null,
      history,
    }
  }

  const gate = GATES.find((g) => g.name === gateRun.failed_gate)
  if (!gate) {
    return {
      status: 'error',
      iteration,
      message: 'Gate runner reported an unknown gate name: "' + gateRun.failed_gate + '".',
      gates: gateRun.results,
      history,
    }
  }

  attempts[gate.name] += 1
  const attempt = attempts[gate.name]

  if (attempt > MAX_ATTEMPTS_PER_GATE) {
    return {
      status: 'user_needed',
      iterations: iteration,
      failed_gate: gate.name,
      failed_layer: gate.layer,
      gate_output: gateRun.failed_output,
      attempts: attempts[gate.name] - 1,
      history,
      next_step: 'Gate ' + gate.name + ' survived ' + MAX_ATTEMPTS_PER_GATE + ' fix attempts. Decide with the user: change the requirement, change the gate, or fix it by hand.',
    }
  }

  if (!hasBudget()) {
    return {
      status: 'budget_exhausted',
      iterations: iteration,
      failed_gate: gate.name,
      gate_output: gateRun.failed_output,
      history,
      next_step: 'Token target nearly spent. Re-run the workflow with a larger target to continue.',
    }
  }

  log('Gate ' + gate.layer + ' (' + gate.name + ') failed - dispatching fix attempt ' + attempt + '/' + MAX_ATTEMPTS_PER_GATE + '.')

  phase('Fix')
  const fix = await runFix(gate, gateRun.failed_output, attempt, history[gate.name])

  if (!fix) {
    return {
      status: 'error',
      iterations: iteration,
      failed_gate: gate.name,
      message: 'Fix subagent for ' + gate.name + ' produced no result.',
      history,
    }
  }

  history[gate.name].push('Attempt ' + attempt + ': ' + fix.summary)
}

return {
  status: 'iteration_cap_reached',
  iterations: iteration,
  last_gate_run: lastGateRun,
  history,
  next_step: 'Hit the ' + MAX_ITERATIONS + '-iteration cap without converging. Review the attempt history with the user before retrying.',
}
