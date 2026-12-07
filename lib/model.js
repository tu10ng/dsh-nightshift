import { randomUUID } from 'node:crypto'
import { checkInScope, parseScope } from './scope.js'
import { isOpen, isTableGoal, orderedIds, parseKey, rowId, tableCases, tableHead } from './table-goal.js'

/**
 * Nightshift domain model. Pure data and transitions, no IO.
 *
 * A Session record holds at most one current Plan and one current Run:
 *
 * - Plan: a versioned task definition written by the Router. `draft` until the
 *   user confirms it, then immutable. A new version replaces it, whole or task
 *   by task (`editPlan`), and says what changed. Each task names at most one
 *   job, and a job has at most one task in a plan. While a run is going, the
 *   Router may append tasks and change those not yet dispatched: that version
 *   is confirmed at once and the run takes it in.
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
const MAX_NOT_RUN = 200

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
    /** A Router notification that failed and can be retried: { id, text, error, at }. */
    notice: null,
    /**
     * Set on a 夜航 Session (`nightly.js`): { date, machines, machineFeature, jobs[{ id, name, mode }], startAt,
     * user{ out[{id,name}], in[{id,name}] } (what the user sent to take out and add), adjust{ drop[], add[],
     * machines|null } (the user's changes not sent yet), update{ at, from }|null (sent, the Router on it) }.
     * Its plans must keep to it (`checkNightPlan`).
     */
    night: null,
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

/** Every name must be one of the job's goals; the refusal lists them, so the Router can pick. */
export function checkGoalNames(names, goals, field = 'goals') {
  const known = new Set(goals.map(goal => goal.name))
  const unknown = names.filter(name => !known.has(name))
  if (unknown.length === 0) return
  const list = goals.map(goal => `「${goal.name}」`).join('')
  throw fail('unknown-goal', `${field}：作业里没有目标${unknown.map(name => `「${name}」`).join('')}。${list ? `作业的目标有：${list}` : '作业还没有目标'}。是写法不同就照列表改；确实是新目标，先和用户商定，用 nightshift_goal_save 加进团队目标。`)
}

/**
 * What a job's task is given for the inputs its features ask at each
 * execution (`job.inputs`): every one filled, nothing else, in the job's
 * order. The refusal says how each is filled, for the Router to ask the user.
 */
function parseInputs(input, job, field) {
  if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input))) throw fail('invalid-request', `${field} 是 { 输入名称: 值 }，如 { "机器": "192+194" }`)
  const given = {}
  for (const [name, value] of Object.entries(input ?? {})) {
    const filled = text(value, `${field}.${name}`, { max: 300, optional: true })
    if (filled) given[name.trim()] = filled
  }
  if (!job) {
    if (Object.keys(given).length > 0) throw fail('invalid-request', `${field}：输入是作业每次执行要填的；零散任务用到的机器等写进 requirement 或 goal`)
    return {}
  }
  const asked = job.inputs ?? []
  const unknown = Object.keys(given).filter(name => !asked.some(item => item.name === name))
  if (unknown.length > 0) {
    throw fail('invalid-request', `${field}：作业「${job.name}」每次执行不填${unknown.map(name => `「${name}」`).join('')}；${asked.length ? `要填的是${asked.map(item => `「${item.name}」`).join('')}` : '它没有要填的输入'}`)
  }
  const missing = asked.filter(item => !given[item.name])
  if (missing.length > 0) {
    throw fail('invalid-request', `${field}：作业「${job.name}」每次执行要填${missing.map(item => `「${item.name}」（条件 ${item.name} = ${item.condition}；填法：${item.input}）`).join('')}。用户在作业页或对话里指定过就照用；没指定就先在对话里问用户，不要自己挑`)
  }
  return Object.fromEntries(asked.map(item => [item.name, given[item.name]]))
}

/**
 * `jobOf(ref, field)` turns a task's `job` reference into the snapshot it
 * keeps, or throws. A job's task may leave out the user's words: the panel
 * shows the job.
 */
function parseTasks(input, jobOf) {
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
    const job = item?.job === undefined || item?.job === null || item?.job === '' ? null : jobOf(item.job, `${field}.job`)
    return {
      id: parseId(item?.id, `${field}.id`),
      job,
      inputs: parseInputs(item?.inputs, job, `${field}.inputs`),
      // Which of the job's goals, and of a table goal which rows, this execution tests; null = all (`scope.js`).
      scope: parseScope(item?.scope, job, `${field}.scope`),
      title: text(item?.title, `${field}.title`, { max: 200 }),
      // A 夜航 plan says why each job runs tonight (a PR that touched it, 每晚必跑…).
      why: text(item?.why, `${field}.why`, { max: 1_000, optional: true }),
      originalPrompt: text(item?.originalPrompt, `${field}.originalPrompt`, { max: 50_000, optional: Boolean(job) }),
      goal: text(item?.goal, `${field}.goal`),
      deliverables,
      dependsOn: parseIdList(item?.dependsOn),
      steps,
      // A task without steps has only its own limit to go by.
      limitMinutes: parseMinutes(item?.limitMinutes, `${field}.limitMinutes`, { optional: steps.length > 0 }),
      limitBasis: text(item?.limitBasis, `${field}.limitBasis`, { max: 300, optional: true }),
    }
  })
  checkGraph(tasks, '任务')
  checkJobs(tasks)
  return tasks
}

/** A job is one piece of work: at most one task of a plan runs it. */
export function checkJobs(tasks) {
  const seen = new Map()
  for (const task of tasks) {
    if (!task.job) continue
    const other = seen.get(task.job.id)
    if (other) throw fail('invalid-request', `任务「${other}」和「${task.id}」都归入了作业「${task.job.name}」；一个作业在一个计划里只对应一项任务`)
    seen.set(task.job.id, task.id)
  }
}

/**
 * A new draft version. `knowledge` are the knowledge-base entries it read, already resolved `{ entry, title }`;
 * `jobOf` resolves each task's job to the snapshot it keeps (`{ id, name,
 * version, service, conditions, goals, inputs }`), so a run shows the definitions it ran.
 * `changes` says what differs from `previous`, with the Router's `reason`.
 */
export function buildPlan(input, previous, knowledge, jobOf, { reason = '', duringRun = false, notRun = null } = {}) {
  const tasks = parseTasks(input?.tasks, jobOf)
  return {
    id: previous?.id ?? randomUUID(),
    version: (previous?.version ?? 0) + 1,
    status: 'draft',
    requirement: text(input?.requirement, 'requirement', { max: 50_000 }),
    summary: text(input?.summary, 'summary', { max: 10_000 }),
    knowledge,
    tasks,
    notRun: settleNotRun(notRun ?? parseNotRun(input?.notRun, jobOf), tasks),
    changes: previous ? { from: previous.version, ...diffTasks(previous.tasks, tasks), reason, duringRun, at: Date.now() } : null,
    createdAt: Date.now(),
    confirmedAt: null,
  }
}

/**
 * A 夜航 plan's jobs that don't run tonight, as the Router gives them: `{ job, reason }`, the job by
 * id or name. Kept as `{ job: { id, name }, reason }`.
 */
export function parseNotRun(input, jobOf) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input) || input.length > MAX_NOT_RUN) throw fail('invalid-request', `notRun 必须是最多 ${MAX_NOT_RUN} 项的数组`)
  return input.map((item, index) => {
    const field = `notRun[${index}]`
    const { id, name } = jobOf(item?.job, `${field}.job`)
    return { job: { id, name }, reason: text(item?.reason, `${field}.reason`, { max: 1_000 }) }
  })
}

/** One entry per job, none for a job the plan has a task for. */
function settleNotRun(entries, tasks) {
  const planned = new Set(tasks.map(task => task.job?.id).filter(Boolean))
  const seen = new Set()
  return entries.filter(entry => !planned.has(entry.job.id) && !seen.has(entry.job.id) && seen.add(entry.job.id))
}

/** Task ids added and changed, and the tasks removed, from one version's tasks to the next. */
function diffTasks(before, after) {
  const old = new Map(before.map(task => [task.id, task]))
  return {
    added: after.filter(task => !old.has(task.id)).map(task => task.id),
    changed: after.filter(task => old.has(task.id) && JSON.stringify(old.get(task.id)) !== JSON.stringify(task)).map(task => task.id),
    removed: before.filter(task => !after.some(item => item.id === task.id)).map(task => ({ id: task.id, title: task.title })),
  }
}

/**
 * The next version, changed task by task: each `upsert` item adds a task, or
 * replaces the fields it gives of the task with its id; `remove` drops tasks;
 * `requirement`, `summary` and `knowledge` (already resolved) replace the
 * plan's when given. Tasks in `locked` may not be changed or removed. A kept
 * task keeps its job snapshot; a job given anew is resolved by `jobOf`.
 */
export function editPlan(previous, input, knowledge, jobOf, { reason, locked = new Set(), duringRun = false }) {
  const upserts = input?.upsert ?? []
  if (!Array.isArray(upserts) || upserts.length > MAX_TASKS) throw fail('invalid-request', `upsert 必须是最多 ${MAX_TASKS} 项的数组`)
  const removals = parseIdList(input?.remove)
  if (upserts.length === 0 && removals.length === 0 && input?.requirement === undefined && input?.summary === undefined && knowledge === undefined && input?.notRun === undefined) {
    throw fail('invalid-request', '没有要改的内容：给 upsert、remove、requirement、summary、knowledge 或 notRun')
  }
  const known = new Set(previous.tasks.map(task => task.id))
  for (const id of removals) {
    if (!known.has(id)) throw fail('unknown-task', `remove：计划里没有任务 ${id}`)
    if (locked.has(id)) throw fail('invalid-state', `任务 ${id} 已经下发过，不能删除；本轮不做就用 nightshift_skip`)
  }
  const tasks = previous.tasks.filter(task => !removals.includes(task.id)).map(task => ({ ...task }))
  for (const [index, item] of upserts.entries()) {
    const id = String(item?.id ?? '').trim()
    if (!id) throw fail('invalid-request', `upsert[${index}].id 不能为空`)
    if (removals.includes(id)) throw fail('invalid-request', `任务 ${id} 同时在 upsert 和 remove 里`)
    if (locked.has(id)) throw fail('invalid-state', `任务 ${id} 已经下发过，不能修改；要补做就追加一项新任务`)
    const at = tasks.findIndex(task => task.id === id)
    if (at === -1) tasks.push({ ...item, id })
    else tasks[at] = { ...tasks[at], ...item, id }
  }
  const kept = new Set(previous.tasks.map(task => task.job).filter(Boolean))
  const resolve = (ref, field) => (kept.has(ref) ? ref : jobOf(ref, field))
  // Given entries join the plan's, replacing those of the same job.
  const notRun = input?.notRun === undefined ? previous.notRun ?? [] : [...parseNotRun(input.notRun, jobOf), ...(previous.notRun ?? [])]
  return buildPlan(
    { requirement: input?.requirement ?? previous.requirement, summary: input?.summary ?? previous.summary, tasks },
    previous,
    knowledge ?? previous.knowledge,
    resolve,
    { reason, duringRun, notRun },
  )
}

/**
 * Plans (and runs' plan snapshots) from before tasks had their own job carry
 * one `job` for the whole plan: every task gets it, and the goal subsets
 * tasks used to claim are dropped. Plans from before the knowledge base list
 * `templates`; their ids still resolve, as old template ids, to the entries
 * they moved to. Plans from before inputs ask none. Changes `plan` in place; returns it.
 */
export function upgradePlan(plan) {
  if (!plan || typeof plan !== 'object') return plan
  if (!Array.isArray(plan.knowledge)) plan.knowledge = (plan.templates ?? []).map(item => ({ entry: item.templateId, title: item.name }))
  delete plan.templates
  plan.notRun ??= []
  for (const task of plan.tasks ?? []) {
    if (task.job === undefined) task.job = plan.job ?? null
    if (task.job) task.job.inputs ??= []
    task.inputs ??= {}
    task.why ??= ''
    task.scope ??= null
    delete task.goals
  }
  delete plan.job
  return plan
}

export function upgradeRun(run) {
  if (run?.plan) upgradePlan(run.plan)
  return run
}

// ------------------------------------------------------------------- run

export function freshStepRun() {
  return { status: 'pending', summary: '', at: null, startedAt: null, endedAt: null }
}

export function freshTaskRun(definition) {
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

/**
 * Where a task's dependencies stand: met once each is accepted as done;
 * broken by one that was skipped or accepted as failed or blocked, which
 * leaves the task for the Router to skip.
 */
export function dependencyState(run, definition) {
  const broken = definition.dependsOn.filter(id => {
    const task = run.tasks[id]
    return task.status === 'skipped' || (task.status === 'accepted' && latestResult(task)?.kind !== 'done')
  })
  const met = broken.length === 0 && definition.dependsOn.every(id => run.tasks[id].status === 'accepted')
  return { met, broken }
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
 * task has no job, so none may be given). `value` is what the panel shows;
 * `number`, when there is one, is what trends and changes are computed on.
 * A table goal's result is its `rows` instead, one per case the run covered,
 * each with a verdict and a number per metric; its own verdict is the worst row's.
 */
export function parseGoalResults(input, goals) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input) || input.length > 100) throw fail('invalid-request', 'goals 必须是最多 100 项的数组')
  if (input.length === 0) return []
  if (!goals) throw fail('invalid-request', 'goals：这项任务没有归入作业，没有目标可以汇报')
  checkGoalNames([...new Set(input.map((item, index) => text(item?.name, `goals[${index}].name`, { max: 80 })))], goals)
  const results = input.map((item, index) => {
    const field = `goals[${index}]`
    const goal = goals.find(entry => entry.name === String(item.name).trim())
    if (isTableGoal(goal)) return parseTableResult(item, goal, field)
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
  return results
}

/**
 * A table goal's rows as reported, by row id. A row is named by `key` (its key
 * values) or, for a one-key-column table, `case`. Rows a closed table doesn't
 * list are refused with the list; an open table takes them.
 */
function parseTableResult(item, goal, field) {
  if (!Array.isArray(item?.rows) || item.rows.length === 0 || item.rows.length > 200) throw fail('invalid-request', `${field}.rows：「${goal.name}」是表格目标，结果写在 rows 里（每个这次测了的行一项，最多 200 行）`)
  const metrics = new Set(goal.metrics.map(metric => metric.name))
  const known = new Set(tableCases(goal).map(key => rowId(goal, key)))
  const rows = {}
  item.rows.forEach((row, index) => {
    const at = `${field}.rows[${index}]`
    const key = parseKey(goal, row?.key ?? row?.case, `${at}.key`)
    const id = rowId(goal, key)
    if (!isOpen(goal) && !known.has(id)) throw fail('unknown-goal', `${at}.key：「${goal.name}」没有「${id}」这一行。它的行有：${[...known].map(name => `「${name}」`).join('')}。确实是新的一行，先用 nightshift_goal_save 加进这个团队目标的 cases`)
    const status = String(row?.status ?? '').trim()
    if (!GOAL_STATUSES.includes(status)) throw fail('invalid-request', `${at}.status 只能是 ${GOAL_STATUSES.join(' / ')}`)
    const values = {}
    for (const [name, raw] of Object.entries(row?.values ?? {})) {
      if (!metrics.has(name)) throw fail('unknown-goal', `${at}.values：「${goal.name}」没有指标「${name}」。它的指标有：${goal.metrics.map(metric => `「${metric.name}」`).join('')}`)
      const number = raw === null || raw === '' ? null : Number(raw)
      if (number !== null && !Number.isFinite(number)) throw fail('invalid-request', `${at}.values.${name} 必须是数值`)
      values[name] = number
    }
    rows[id] = { key, status, values, note: clip(String(row?.note ?? '').trim(), 2_000) }
  })
  const ordered = Object.fromEntries(orderedIds(goal, [rows]).filter(id => rows[id]).map(id => [id, rows[id]]))
  return { name: goal.name, ...tableHead(ordered), number: null, note: clip(String(item?.note ?? '').trim(), 8_000), rows: ordered }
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

/**
 * Record goal results and the revision on a task. The latest result of each
 * name wins; a table goal's rows add up over reports, the latest of each case winning.
 */
export function applyGoals(taskRun, results, revision, at = Date.now()) {
  taskRun.goals ??= {}
  for (const { name, ...result } of results) {
    const before = taskRun.goals[name]
    if (result.rows && before?.rows) {
      const rows = { ...before.rows, ...result.rows }
      taskRun.goals[name] = { ...result, ...tableHead(rows), rows, note: result.note || before.note, at }
    } else taskRun.goals[name] = { ...result, at }
  }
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
  // A Worker reports what its task's scope covers; the Router may still record more at acceptance.
  checkInScope(goalResults, definition.scope ?? null)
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
 * keeps each task's job, its accepted goal results and revision, and each
 * task's and step's outcome and duration, so the executions of one job can be
 * compared without reading runs back.
 */
export function summarizeRun(run, sessionId = null) {
  return {
    runId: run.id,
    sessionId,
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
      // Only what the Router accepted is filed under the job.
      const accepted = task.status === 'accepted'
      return {
        id: definition.id,
        title: definition.title,
        jobId: definition.job?.id ?? null,
        jobVersion: definition.job?.version ?? null,
        inputs: definition.inputs ?? {},
        scope: definition.scope ?? null,
        goals: accepted ? Object.fromEntries(Object.entries(task.goals ?? {}).map(([name, result]) => [name, { ...result, revision: task.revision ?? null }])) : {},
        revision: accepted ? task.revision ?? null : null,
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
 * results to review, work to dispatch while nothing runs, tasks to skip
 * because a dependency didn't succeed, or the final report.
 * Null when the Router is only waiting on Workers.
 */
export function routerPending(run) {
  const tasks = run.plan.tasks.map(definition => ({ definition, task: run.tasks[definition.id] }))
  const review = tasks.filter(({ task }) => task.status === 'review')
  const idle = !tasks.some(({ task }) => task.status === 'running')
  const dispatchable = idle
    ? tasks.filter(({ definition, task }) => task.status === 'pending' && dependencyState(run, definition).met)
    : []
  const toSkip = tasks.filter(({ definition, task }) => task.status === 'pending' && dependencyState(run, definition).broken.length > 0)
  const closed = tasks.every(({ task }) => task.status === 'accepted' || task.status === 'skipped')
  if (review.length === 0 && dispatchable.length === 0 && toSkip.length === 0 && !closed) return null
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
    toSkip: toSkip.map(({ definition }) => definition),
    closed,
  }
}
