import { randomUUID } from 'node:crypto'

/**
 * Nightshift domain model. Pure data and transitions, no IO.
 *
 * A Session record holds at most one current Plan and one current Run:
 *
 * - Plan: a versioned task definition written by the Router. `draft` until the
 *   user confirms it, then immutable. A new version replaces it.
 * - Run: one execution of a confirmed Plan version. It snapshots the plan it
 *   runs, so an archived Run is self-contained. `running` → `finished`
 *   (Router finish) or `stopped` (user stop). Ended runs go to the cross-Session
 *   ledger (`ledger.js`); running the same plan again is simply a new Run.
 *
 * The stage shown to the user is always derived (`stageOf`), never stored.
 */

export const TASK_STATUSES = ['pending', 'running', 'review', 'accepted', 'skipped', 'cancelled']
export const STEP_STATUSES = ['pending', 'running', 'done', 'blocked', 'failed', 'skipped']
export const RESULT_KINDS = ['done', 'blocked', 'failed']
export const REPORT_KINDS = ['progress', ...RESULT_KINDS]
/** A goal result's verdict: what colour it gets and whether it counts as a regression. */
export const GOAL_STATUSES = ['pass', 'warn', 'fail', 'untested']

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/
const MAX_TASKS = 64
const MAX_STEPS = 32
const MAX_PROGRESS = 100

export function fail(code, message) {
  const value = new Error(message)
  value.code = code
  return value
}

export function text(value, field, { max = 20_000, optional = false } = {}) {
  const result = String(value ?? '').trim()
  if (!optional && !result) throw fail('invalid-request', `${field} 不能为空`)
  if (result.length > max) throw fail('invalid-request', `${field} 超过 ${max} 字符`)
  return result
}

export function clip(value, max) {
  const raw = String(value ?? '')
  return raw.length > max ? `${raw.slice(0, max)}\n…[已截断，完整内容请放 artifacts]` : raw
}

export function freshSession(sessionId) {
  return {
    sessionId,
    entered: false,
    plan: null,
    run: null,
    runCount: 0,
    schedule: null,
    /** A Router notification that failed and can be retried: { id, text, error, at }. */
    notice: null,
    updatedAt: Date.now(),
  }
}

// ------------------------------------------------------------------ plan

function parseId(value, field) {
  const id = text(value, field, { max: 48 })
  if (!ID_PATTERN.test(id)) throw fail('invalid-request', `${field}「${id}」只能是小写字母、数字和连字符`)
  return id
}

/** A time limit in minutes: 0.5 to one day. */
export function parseMinutes(value, field, { optional = false } = {}) {
  if ((value === undefined || value === null || value === '') && optional) return null
  const minutes = Number(value)
  if (!Number.isFinite(minutes) || minutes < 0.5 || minutes > 1_440) throw fail('invalid-request', `${field} 必须是 0.5–1440 之间的分钟数`)
  return Math.round(minutes * 10) / 10
}

function parseIdList(value) {
  return Array.isArray(value) ? [...new Set(value.map(item => String(item).trim()).filter(Boolean))] : []
}

/** Unique ids, known dependencies, no self-edges, no cycles. */
function checkGraph(nodes, label) {
  const byId = new Map()
  for (const node of nodes) {
    if (byId.has(node.id)) throw fail('invalid-request', `${label} id「${node.id}」重复`)
    byId.set(node.id, node)
  }
  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      if (dependency === node.id) throw fail('invalid-request', `${label}「${node.id}」不能依赖自身`)
      if (!byId.has(dependency)) throw fail('invalid-request', `${label}「${node.id}」依赖了不存在的「${dependency}」`)
    }
  }
  const done = new Set()
  const visiting = new Set()
  const visit = id => {
    if (done.has(id)) return
    if (visiting.has(id)) throw fail('invalid-request', `${label}依赖存在环（经过「${id}」）`)
    visiting.add(id)
    byId.get(id).dependsOn.forEach(visit)
    visiting.delete(id)
    done.add(id)
  }
  nodes.forEach(node => visit(node.id))
}

function parseSteps(input, field) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input) || input.length > MAX_STEPS) throw fail('invalid-request', `${field} 必须是最多 ${MAX_STEPS} 项的数组`)
  const steps = input.map((item, index) => ({
    id: parseId(item?.id, `${field}[${index}].id`),
    title: text(item?.title, `${field}[${index}].title`, { max: 200 }),
    detail: text(item?.detail, `${field}[${index}].detail`, { max: 4_000, optional: true }),
    dependsOn: parseIdList(item?.dependsOn),
    limitMinutes: parseMinutes(item?.limitMinutes, `${field}[${index}].limitMinutes`),
    limitBasis: text(item?.limitBasis, `${field}[${index}].limitBasis`, { max: 300, optional: true }),
  }))
  checkGraph(steps, '子步骤')
  return steps
}

/** A task's goals: names of the job's goals it is to report on. */
function parseTaskGoals(input, field, job) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw fail('invalid-request', `${field} 必须是目标名称的数组`)
  if (!job) throw fail('invalid-request', `${field}：计划没有归入作业，没有目标可以指定`)
  const names = [...new Set(input.map(item => String(item ?? '').trim()).filter(Boolean))]
  checkGoalNames(names, job.goals, field)
  return names
}

/** Every name must be one of the job's goals; the refusal lists them, so the Router can pick. */
export function checkGoalNames(names, goals, field = 'goals') {
  const known = new Set(goals.map(goal => goal.name))
  const unknown = names.filter(name => !known.has(name))
  if (unknown.length === 0) return
  const list = goals.map(goal => `「${goal.name}」`).join('')
  throw fail('unknown-goal', `${field}：作业里没有目标${unknown.map(name => `「${name}」`).join('')}。${list ? `作业的目标有：${list}` : '作业还没有目标'}。是写法不同就照列表改；确实是新目标，先用 nightshift_job_save 加进作业。`)
}

/** `job` is the plan's job snapshot or null: a job's plan may leave out the user's words and names its goals. */
function parseTasks(input, job = null) {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_TASKS) {
    throw fail('invalid-request', `tasks 必须包含 1–${MAX_TASKS} 项任务`)
  }
  const tasks = input.map((item, index) => {
    const field = `tasks[${index}]`
    const deliverables = Array.isArray(item?.deliverables)
      ? item.deliverables.map((value, i) => text(value, `${field}.deliverables[${i}]`, { max: 2_000 }))
      : []
    if (deliverables.length === 0) throw fail('invalid-request', `${field} 至少需要一项交付物`)
    const steps = parseSteps(item?.steps, `${field}.steps`)
    return {
      id: parseId(item?.id, `${field}.id`),
      title: text(item?.title, `${field}.title`, { max: 200 }),
      originalPrompt: text(item?.originalPrompt, `${field}.originalPrompt`, { max: 50_000, optional: Boolean(job) }),
      goal: text(item?.goal, `${field}.goal`),
      deliverables,
      dependsOn: parseIdList(item?.dependsOn),
      steps,
      // A task without steps has only its own limit to go by.
      limitMinutes: parseMinutes(item?.limitMinutes, `${field}.limitMinutes`, { optional: steps.length > 0 }),
      limitBasis: text(item?.limitBasis, `${field}.limitBasis`, { max: 300, optional: true }),
      goals: parseTaskGoals(item?.goals, `${field}.goals`, job),
    }
  })
  checkGraph(tasks, '任务')
  return tasks
}

/**
 * A new draft version. `templates` are already resolved `{ templateId, name }`;
 * `job` is a snapshot of the job the plan is filed under (`{ id, name, version,
 * service, conditions, goals }`), or null, so a run shows the definition it ran.
 */
export function buildPlan(input, previous, templates, job = null) {
  return {
    id: previous?.id ?? randomUUID(),
    version: (previous?.version ?? 0) + 1,
    status: 'draft',
    requirement: text(input?.requirement, 'requirement', { max: 50_000 }),
    summary: text(input?.summary, 'summary', { max: 10_000 }),
    templates,
    job,
    tasks: parseTasks(input?.tasks, job),
    createdAt: Date.now(),
    confirmedAt: null,
  }
}

// ------------------------------------------------------------------- run

export function freshStepRun() {
  return { status: 'pending', summary: '', at: null, startedAt: null, endedAt: null }
}

function freshTaskRun(definition) {
  return {
    status: 'pending',
    worker: null,
    steps: Object.fromEntries(definition.steps.map(step => [step.id, freshStepRun()])),
    /** Router extensions, newest last: { stepId (null = the task), startedAt (the attempt), minutes, reason, at, deadline }. */
    extensions: [],
    /** Deadlines already reported to the Router, by `deadlineKey`. */
    alerted: {},
    /** Progress entries (summary + step changes), newest last, bounded. */
    progress: [],
    /** Result reports (done/blocked/failed), each a version Router can review. */
    results: [],
    followups: [],
    /** Router acceptance or skip note. */
    review: null,
    /** Results by goal name, the latest report of each: { status, value, number, note, at }. */
    goals: {},
    /** The code the task ran: { branch, commit, committedAt, at }, or null. */
    revision: null,
    error: null,
    startedAt: null,
    updatedAt: null,
  }
}

export function newRun(plan, number) {
  return {
    id: randomUUID(),
    number,
    status: 'running',
    plan: structuredClone(plan),
    tasks: Object.fromEntries(plan.tasks.map(task => [task.id, freshTaskRun(task)])),
    finalReport: null,
    startedAt: Date.now(),
    endedAt: null,
  }
}

/** The Run that executes the current plan version, if any. */
export function currentRun(record) {
  const { plan, run } = record
  if (!plan || !run) return null
  return run.plan.id === plan.id && run.plan.version === plan.version ? run : null
}

export function runningRun(record) {
  return record.run?.status === 'running' ? record.run : null
}

/**
 * discuss → review → ready → running → accepting → done.
 * A stopped run puts the plan back to `ready`: starting again is a new Run.
 */
export function stageOf(record) {
  const { plan } = record
  if (!plan) return 'discuss'
  if (plan.status === 'draft') return 'review'
  const run = currentRun(record)
  if (run?.status === 'running') {
    return Object.values(run.tasks).some(task => task.status === 'pending' || task.status === 'running')
      ? 'running'
      : 'accepting'
  }
  if (run?.status === 'finished') return 'done'
  return 'ready'
}

export function latestResult(taskRun) {
  return taskRun.results.at(-1) ?? null
}

/** Every distinct lesson the run's Workers reported, across all result versions. */
export function runLessons(run) {
  const seen = new Set()
  return run.plan.tasks.flatMap(definition => (run.tasks[definition.id]?.results ?? [])
    .flatMap(result => result.lessons ?? [])
    .filter(lesson => !seen.has(lesson) && seen.add(lesson))
    .map(lesson => ({ taskId: definition.id, title: definition.title, lesson })))
}

export function taskDefinition(run, taskId) {
  const definition = run.plan.tasks.find(task => task.id === taskId)
  if (!definition) throw fail('unknown-task', `计划里没有任务 ${taskId}`)
  return definition
}

export function countTasks(run) {
  const counts = { total: 0, pending: 0, running: 0, review: 0, accepted: 0, skipped: 0, cancelled: 0, failed: 0, blocked: 0 }
  for (const task of Object.values(run.tasks)) {
    counts.total += 1
    counts[task.status] += 1
    const outcome = latestResult(task)?.kind
    if (outcome === 'failed' || outcome === 'blocked') counts[outcome] += 1
  }
  return counts
}

/**
 * Goal results as reported: each names one of the job's `goals` (null = the
 * plan has no job, so none may be given). `value` is what the panel shows;
 * `number`, when there is one, is what trends and changes are computed on.
 */
export function parseGoalResults(input, goals) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input) || input.length > 100) throw fail('invalid-request', 'goals 必须是最多 100 项的数组')
  if (input.length === 0) return []
  if (!goals) throw fail('invalid-request', 'goals：这一轮的计划没有归入作业，没有目标可以汇报')
  const results = input.map((item, index) => {
    const field = `goals[${index}]`
    const status = String(item?.status ?? '').trim()
    if (!GOAL_STATUSES.includes(status)) throw fail('invalid-request', `${field}.status 只能是 ${GOAL_STATUSES.join(' / ')}`)
    const number = item?.number === undefined || item?.number === null || item?.number === '' ? null : Number(item.number)
    if (number !== null && !Number.isFinite(number)) throw fail('invalid-request', `${field}.number 必须是数值`)
    return {
      name: text(item?.name, `${field}.name`, { max: 80 }),
      status,
      value: text(item?.value, `${field}.value`, { max: 300 }),
      number,
      note: clip(String(item?.note ?? '').trim(), 8_000),
    }
  })
  checkGoalNames([...new Set(results.map(item => item.name))], goals)
  return results
}

/** The code a task ran on; `commit` is what the history view lines runs up by. */
export function parseRevision(input) {
  if (input === undefined || input === null) return null
  if (typeof input !== 'object') throw fail('invalid-request', 'revision 必须是 { branch, commit, committedAt }')
  const committed = input.committedAt === undefined || input.committedAt === null || input.committedAt === '' ? null : Date.parse(String(input.committedAt))
  if (committed !== null && !Number.isFinite(committed)) throw fail('invalid-request', 'revision.committedAt 必须是 ISO 时间（如 git log -1 --format=%cI 的输出）')
  return {
    branch: text(input.branch, 'revision.branch', { max: 200, optional: true }),
    commit: text(input.commit, 'revision.commit', { max: 80 }),
    committedAt: committed,
  }
}

/** Record goal results (the latest of each name wins) and the revision on a task. */
export function applyGoals(taskRun, results, revision, at = Date.now()) {
  taskRun.goals ??= {}
  for (const { name, ...result } of results) taskRun.goals[name] = { ...result, at }
  if (revision) taskRun.revision = { ...revision, at }
}

/**
 * Validate and apply one Worker report. The whole report is checked before
 * anything is written, so a bad step id leaves the task untouched.
 * @returns the stored result for done/blocked/failed, or null for progress.
 */
export function applyReport(taskRun, definition, input, goals = null) {
  const kind = text(input?.kind, 'kind', { max: 20 })
  if (!REPORT_KINDS.includes(kind)) throw fail('invalid-request', `kind 只能是 ${REPORT_KINDS.join(' / ')}`)
  const summary = clip(text(input?.summary, 'summary', { max: 12_000 }), 12_000)
  const known = new Set(definition.steps.map(step => step.id))
  const steps = (Array.isArray(input?.steps) ? input.steps : []).map((item, index) => {
    const stepId = String(item?.stepId ?? '').trim()
    if (!known.has(stepId)) throw fail('invalid-request', `steps[${index}]：任务没有子步骤「${stepId}」`)
    const status = String(item?.status ?? '').trim()
    if (!STEP_STATUSES.includes(status)) throw fail('invalid-request', `steps[${index}].status 只能是 ${STEP_STATUSES.join(' / ')}`)
    return { stepId, status, summary: clip(String(item?.summary ?? '').trim(), 2_000) }
  })
  const goalResults = parseGoalResults(input?.goals, goals)
  const revision = parseRevision(input?.revision)
  const at = Date.now()
  applyGoals(taskRun, goalResults, revision, at)
  for (const update of steps) {
    const previous = taskRun.steps[update.stepId] ?? freshStepRun()
    const next = { status: update.status, summary: update.summary, at, startedAt: previous.startedAt, endedAt: null }
    if (update.status === 'pending') next.startedAt = null
    else if (update.status === 'running') next.startedAt = previous.status === 'running' && previous.startedAt ? previous.startedAt : at
    else next.endedAt = previous.status === update.status && previous.endedAt ? previous.endedAt : at
    taskRun.steps[update.stepId] = next
  }
  taskRun.updatedAt = at
  if (kind === 'progress') {
    taskRun.progress.push({ at, summary, steps: steps.map(({ stepId, status }) => ({ stepId, status })) })
    if (taskRun.progress.length > MAX_PROGRESS) taskRun.progress = taskRun.progress.slice(-MAX_PROGRESS)
    return null
  }
  const result = {
    id: randomUUID(),
    version: taskRun.results.length + 1,
    kind,
    summary,
    details: clip(input?.details, 120_000),
    artifacts: (Array.isArray(input?.artifacts) ? input.artifacts : []).slice(0, 50).map(item => ({
      label: clip(item?.label ?? '产物', 500),
      target: clip(item?.target, 4_000),
    })),
    issues: (Array.isArray(input?.issues) ? input.issues : []).slice(0, 50).map(item => clip(item, 4_000)),
    lessons: [...new Set((Array.isArray(input?.lessons) ? input.lessons : []).map(item => clip(String(item ?? '').trim(), 4_000)).filter(Boolean))].slice(0, 30),
    synthetic: false,
    at,
  }
  taskRun.results.push(result)
  taskRun.status = 'review'
  taskRun.review = null
  return result
}

/**
 * The ledger row of an ended run; the full run lives in its own file. `tasks`
 * keeps each task's and step's outcome and duration, so runs of one job can be
 * compared without reading them back.
 */
export function summarizeRun(run, sessionId = null) {
  // Only what the Router accepted is filed under the job; a later task's result of the same goal wins.
  const goals = {}
  let revision = null
  for (const definition of run.plan.tasks) {
    const task = run.tasks[definition.id]
    if (task.status !== 'accepted') continue
    for (const [name, result] of Object.entries(task.goals ?? {})) goals[name] = { ...result, revision: task.revision ?? null }
    revision ??= task.revision ?? null
  }
  return {
    runId: run.id,
    sessionId,
    jobId: run.plan.job?.id ?? null,
    jobVersion: run.plan.job?.version ?? null,
    revision,
    goals,
    planId: run.plan.id,
    number: run.number,
    planVersion: run.plan.version,
    summary: run.plan.summary,
    status: run.status,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    counts: countTasks(run),
    hasFinalReport: Boolean(run.finalReport),
    tasks: run.plan.tasks.map(definition => {
      const task = run.tasks[definition.id]
      const first = task.results[0]
      return {
        id: definition.id,
        title: definition.title,
        status: task.status,
        outcome: latestResult(task)?.kind ?? null,
        ms: first && task.startedAt ? first.at - task.startedAt : null,
        steps: definition.steps.map(step => {
          const state = task.steps[step.id]
          return {
            id: step.id,
            title: step.title,
            status: state?.status ?? 'pending',
            ms: state?.startedAt && state.endedAt ? state.endedAt - state.startedAt : null,
          }
        }),
      }
    }),
  }
}

// ---------------------------------------------------------- time limits

/**
 * When a running step (or, with no `step`, a task still without a first
 * result) is due: the Router's latest extension of this attempt, else its
 * start plus the plan's limit. A task without its own limit gets the sum of
 * its steps' limits. Null when it isn't timed.
 */
export function deadlineOf(definition, taskRun, step = null) {
  const startedAt = step ? taskRun.steps[step.id]?.startedAt : taskRun.startedAt
  if (!startedAt) return null
  const stepId = step?.id ?? null
  const extension = taskRun.extensions?.findLast(item => item.stepId === stepId && item.startedAt === startedAt)
  if (extension) return extension.deadline
  const limit = step ? step.limitMinutes : definition.limitMinutes ?? definition.steps.reduce((sum, item) => sum + (item.limitMinutes ?? 0), 0)
  return limit ? startedAt + limit * 60_000 : null
}

export const deadlineKey = (stepId, deadline) => `${stepId ?? '*'}@${deadline}`

/** Running steps, and running tasks still without a result, past a deadline not yet reported. */
export function overdue(run, now) {
  const items = []
  for (const definition of run.plan.tasks) {
    const taskRun = run.tasks[definition.id]
    if (taskRun.status !== 'running') continue
    const candidates = definition.steps.filter(step => taskRun.steps[step.id]?.status === 'running')
    if (taskRun.results.length === 0) candidates.push(null)
    for (const step of candidates) {
      const deadline = deadlineOf(definition, taskRun, step)
      if (!deadline || now < deadline || taskRun.alerted?.[deadlineKey(step?.id, deadline)]) continue
      const startedAt = step ? taskRun.steps[step.id].startedAt : taskRun.startedAt
      items.push({ definition, step, startedAt, deadline })
    }
  }
  return items
}

/**
 * What the Router owes a running run, and since when nothing has changed:
 * results to review, work to dispatch while nothing runs, or the final report.
 * Null when the Router is only waiting on Workers.
 */
export function routerPending(run) {
  const tasks = run.plan.tasks.map(definition => ({ definition, task: run.tasks[definition.id] }))
  const review = tasks.filter(({ task }) => task.status === 'review')
  const idle = !tasks.some(({ task }) => task.status === 'running')
  const dispatchable = idle
    ? tasks.filter(({ definition, task }) => task.status === 'pending' && definition.dependsOn.every(id => run.tasks[id].status === 'accepted'))
    : []
  const closed = tasks.every(({ task }) => task.status === 'accepted' || task.status === 'skipped')
  if (review.length === 0 && dispatchable.length === 0 && !closed) return null
  const since = Math.max(run.startedAt, ...tasks.flatMap(({ task }) => [
    task.updatedAt ?? 0,
    task.review?.at ?? 0,
    task.results.at(-1)?.at ?? 0,
    task.followups.at(-1)?.at ?? 0,
    task.extensions?.at(-1)?.at ?? 0,
  ]))
  return {
    since,
    review: review.map(({ definition }) => definition),
    dispatchable: dispatchable.map(({ definition }) => definition),
    closed,
  }
}
