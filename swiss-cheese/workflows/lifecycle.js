export const meta = {
  name: 'lifecycle',
  title: 'Swiss Cheese 4-layer lifecycle',
  description: 'Drive a feature through all four Swiss Cheese layers: formalize requirements, fan out read-only task analysis, write failing tests, implement in dependency order, then run the gate loop to completion.',
  whenToUse: 'Use for a cold start on a feature or module when there is no tasks.toml yet, or when requirements changed enough that the whole layer sequence should be re-driven. If gates already exist and you only need the fix-verify cycle, use swiss-cheese:verify-loop instead.',
  phases: [
    { title: 'Requirements', detail: 'formalize design.toml + docs/plans/tasks.toml, topologically ordered' },
    { title: 'Analyze', detail: 'one read-only explorer per task, in parallel' },
    { title: 'Red', detail: 'failing tests per task, written in dependency order' },
    { title: 'Green', detail: 'minimal implementation per task, in dependency order' },
    { title: 'Verify', detail: 'delegates to the swiss-cheese:verify-loop workflow' },
  ],
}

// Write phases run one task at a time on purpose. Parallel writers in a single
// checkout clobber each other, and this plugin deprecated worktree
// orchestration (design.md FR-003.1/FR-003.2), so there is no isolated tree to
// fan out into. Only the read-only Analyze phase is parallel.
const MAX_TASKS = 8
const BUDGET_FLOOR = 60000

const TASKS_SCHEMA = {
  type: 'object',
  properties: {
    project: { type: 'string' },
    spec_path: { type: 'string', description: 'path to the tasks spec that was written, e.g. docs/plans/tasks.toml' },
    tasks: {
      type: 'array',
      description: 'tasks in dependency order (a task never appears before one it depends on)',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          acceptance: { type: 'string', description: 'specific, testable acceptance criteria' },
          deps: { type: 'array', items: { type: 'string' } },
        },
        required: ['id', 'title', 'acceptance', 'deps'],
        additionalProperties: false,
      },
    },
    blocked: { type: 'boolean', description: 'true if requirements are too ambiguous to produce testable tasks' },
    blocked_reason: { type: 'string', description: 'empty string unless blocked is true; name the questions the user must answer' },
  },
  required: ['project', 'spec_path', 'tasks', 'blocked', 'blocked_reason'],
  additionalProperties: false,
}

const ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    task_id: { type: 'string' },
    touch_points: {
      type: 'array',
      description: 'files or modules this task will create or change',
      items: { type: 'string' },
    },
    existing_patterns: { type: 'string', description: 'conventions in this codebase the task must follow' },
    test_surface: { type: 'string', description: 'where tests for this task belong and what they must assert' },
    risks: { type: 'string', description: 'what could make this task fail a gate; empty string if none found' },
  },
  required: ['task_id', 'touch_points', 'existing_patterns', 'test_surface', 'risks'],
  additionalProperties: false,
}

const STEP_SCHEMA = {
  type: 'object',
  properties: {
    task_id: { type: 'string' },
    summary: { type: 'string', description: 'one sentence on what was written' },
    files_changed: { type: 'array', items: { type: 'string' } },
    command_run: { type: 'string', description: 'the verification command run, e.g. make validate-tdd' },
    command_passed: { type: 'boolean', description: 'honest result of that command' },
  },
  required: ['task_id', 'summary', 'files_changed', 'command_run', 'command_passed'],
  additionalProperties: false,
}

function describeTask(task) {
  return [
    'Task ' + task.id + ': ' + task.title,
    'Acceptance: ' + task.acceptance,
    task.deps.length > 0 ? 'Depends on: ' + task.deps.join(', ') : 'Depends on: nothing',
  ].join('\n')
}

function analysisContext(analysis) {
  if (!analysis) return '(no analysis available for this task)'
  return [
    'Touch points: ' + (analysis.touch_points.join(', ') || 'unknown'),
    'Existing patterns: ' + analysis.existing_patterns,
    'Test surface: ' + analysis.test_surface,
    analysis.risks ? 'Known risks: ' + analysis.risks : '',
  ].filter(Boolean).join('\n')
}

function hasBudget() {
  if (!budget.total) return true
  return budget.remaining() > BUDGET_FLOOR
}

async function runStep(prompt, opts) {
  try {
    const result = await agent(prompt, opts)
    if (result) return result
  } catch (err) {
    log('Agent type ' + opts.agentType + ' unavailable (' + err + '); retrying with a general-purpose agent.')
  }
  const fallback = Object.assign({}, opts)
  delete fallback.agentType
  fallback.label = opts.label + ':fallback'
  return await agent(prompt, fallback)
}

const goal = typeof args === 'string' ? args : (args && args.goal) || ''

// ---------------------------------------------------------------- Layer 1
phase('Requirements')
const spec = await runStep(
  [
    'Formalize requirements for the Swiss Cheese lifecycle.',
    goal ? 'Goal from the user: ' + goal : 'No explicit goal given - derive scope from README.md, design.md/design.toml, and docs/.',
    '',
    'Produce or update:',
    '  1. design.toml - requirements with ids and testable acceptance_criteria',
    '  2. docs/plans/tasks.toml - implementable tasks with dependencies',
    '',
    'Rules:',
    '- Every task needs acceptance criteria a test can check. Reject vague criteria.',
    '- Validate the task graph: no dependency cycles, every dep references a real task id.',
    '- Return tasks in dependency order (topologically sorted).',
    '- If the requirements are too ambiguous to make testable tasks, set blocked=true and name the',
    '  open questions instead of inventing scope.',
  ].join('\n'),
  {
    label: 'requirements',
    phase: 'Requirements',
    schema: TASKS_SCHEMA,
    agentType: 'swiss-cheese:requirements-agent',
  },
)

if (!spec) {
  return { status: 'error', message: 'Requirements agent produced no result.' }
}
if (spec.blocked) {
  return {
    status: 'blocked',
    phase: 'Requirements',
    message: spec.blocked_reason,
    next_step: 'Answer the open questions, then re-run this workflow. Design review is upfront by design.',
  }
}
if (spec.tasks.length === 0) {
  return { status: 'blocked', phase: 'Requirements', message: 'No tasks were produced from the requirements.' }
}

const tasks = spec.tasks.slice(0, MAX_TASKS)
if (spec.tasks.length > MAX_TASKS) {
  log('Task list truncated to the first ' + MAX_TASKS + ' of ' + spec.tasks.length + ' tasks (dependency order preserved); re-run to continue the rest.')
}
log('Layer 1 complete: ' + tasks.length + ' tasks from ' + spec.spec_path + '.')

// ---------------------------------------------------------------- Analyze
// Read-only, so this is the one phase that is safe to fan out.
phase('Analyze')
const analyses = await parallel(
  tasks.map((task) => () =>
    agent(
      [
        'Read-only analysis for one Swiss Cheese task. Do NOT edit any file.',
        '',
        describeTask(task),
        '',
        'Find where this task lands in the existing codebase: which files it will touch, which',
        'conventions it must follow, where its tests belong, and what would make it fail a gate.',
      ].join('\n'),
      { label: 'analyze:' + task.id, phase: 'Analyze', schema: ANALYSIS_SCHEMA, effort: 'low' },
    ),
  ),
)
const analysisById = {}
for (const analysis of analyses.filter(Boolean)) {
  analysisById[analysis.task_id] = analysis
}

// ------------------------------------------------------- Layers 2 and 3
// Sequential per task: both phases write to the working tree.
const redResults = []
const greenResults = []

for (const task of tasks) {
  if (!hasBudget()) {
    log('Stopping before task ' + task.id + ': token target nearly spent.')
    break
  }
  const context = analysisContext(analysisById[task.id])

  phase('Red')
  const red = await runStep(
    [
      'Swiss Cheese layer 2 (TDD red phase) for one task.',
      '',
      describeTask(task),
      '',
      context,
      '',
      'Write tests for this task FIRST, before any implementation:',
      '- One test per acceptance criterion, named for traceability to the task id.',
      '- The tests must fail now, for the right reason (missing behavior, not a syntax error).',
      '- Do not write the implementation in this step.',
      '- Run `make validate-tdd` and report honestly whether it passed.',
    ].join('\n'),
    { label: 'red:' + task.id, phase: 'Red', schema: STEP_SCHEMA, agentType: 'swiss-cheese:tdd-agent' },
  )
  if (red) redResults.push(red)

  phase('Green')
  const green = await runStep(
    [
      'Swiss Cheese layer 3 (implementation) for one task.',
      '',
      describeTask(task),
      '',
      context,
      red ? 'Tests just written: ' + red.summary : '',
      '',
      'Write the minimum implementation that makes the tests for this task pass:',
      '- Do not weaken, skip, or delete tests to get green.',
      '- Do not implement other tasks, and do not refactor unrelated code.',
      '- Run `make validate-implementation` and report honestly whether it passed.',
    ].filter(Boolean).join('\n'),
    { label: 'green:' + task.id, phase: 'Green', schema: STEP_SCHEMA, agentType: 'swiss-cheese:implementation-agent' },
  )
  if (green) greenResults.push(green)
}

// ---------------------------------------------------------------- Layer 4
phase('Verify')
let verify = null
try {
  verify = await workflow('swiss-cheese:verify-loop')
} catch (err) {
  log('Could not run the swiss-cheese:verify-loop workflow (' + err + '); falling back to a single gate sweep.')
  verify = await agent(
    'Run `make validate-requirements`, `make validate-tdd`, `make validate-implementation`, and `make validate-verify` in that order, stopping at the first failure. Do not edit any file. Report which gates passed and the failing output if any.',
    { label: 'verify:fallback', phase: 'Verify', effort: 'low' },
  )
}

return {
  status: verify && verify.status ? verify.status : 'completed',
  project: spec.project,
  spec_path: spec.spec_path,
  tasks: tasks.map((t) => t.id),
  tasks_deferred: spec.tasks.slice(tasks.length).map((t) => t.id),
  red: redResults,
  green: greenResults,
  verify,
}
