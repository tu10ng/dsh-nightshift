import { randomUUID } from 'node:crypto'
import { parseCardCounts } from './machine-resources.js'
import { checkInScope, parseScope } from './scope.js'
import { evidenceRevision, isOpen, isTableGoal, orderedIds, parseKey, rowId, tableCases, tableHead } from './table-goal.js'

/**
 * Nightshift domain model. Pure data and transitions, no IO.
 *
 * A Session record holds one plan, a buffer the Router writes task by task:
 *
 *   writing ──done──▶ written ──user confirms──▶ confirmed ──begin──▶ running ──▶ finished | stopped
 *     ▲                 │                          │
 *     └── any change ───┴──────────────────────────┘
 *
 * The Router starts it (`nightshift_plan`: requirement and summary), saves
 * tasks one at a time, and says it is written (`nightshift_plan_done`), where
 * the whole is checked; only a written plan can be confirmed. Any change to
 * a written or confirmed plan puts it back to writing, so what the user
 * confirms is always what runs, and no version needs comparing. While it runs
 * tasks are appended or amended while preserving work in progress. Each task names
 * at most one job; a job may have several tasks in a plan, each one execution
 * of it (the image's own code and the new code, compared in one run).
 *
 * Running, the plan keeps each task's execution state beside it (`states`).
 * Once it ends it is archived as a run record (`toRun`) for the cross-Session
 * ledger (`ledger.js`); the Router writing again starts the next plan, from
 * this one's tasks when it only changes them. Plans written one from another
 * share a `line`, so a task filed under no job compares with its own earlier runs.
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
    /** A Router notification that failed and can be retried: { id, text, error, at }. */
    notice: null,
    /**
     * Set on a 夜航 Session (`nightly.js`): { date, machines, machineCards (absent machine = whole), machineFeature,
     * jobs[{ id, name, mode }], startAt, user{ out[{id,name}], in[{id,name}] } (what the user sent to take out and add),
     * adjust{ drop[], add[], machines|null, machineCards|null } (changes not sent yet), update{ at }|null }.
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

/**
 * Unique ids, known dependencies, no self-edges, no cycles. `partial`: a plan
 * still being written may depend on tasks not saved yet.
 */
function checkGraph(nodes, label, { partial = false } = {}) {
  const byId = new Map()
  for (const node of nodes) {
    if (byId.has(node.id)) throw fail('invalid-request', `${label} id「${node.id}」重复`)
    byId.set(node.id, node)
  }
  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      if (dependency === node.id) throw fail('invalid-request', `${label}「${node.id}」不能依赖自身`)
      if (!byId.has(dependency) && !partial) throw fail('invalid-request', `${label}「${node.id}」依赖了不存在的「${dependency}」`)
    }
  }
  const done = new Set()
  const visiting = new Set()
  const visit = id => {
    if (done.has(id) || !byId.has(id)) return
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
 * order; those named `later` may be left out (a 夜航's machine, which its
 * schedule fills). The refusal says how each is filled, for the Router to ask the user.
 */
function parseInputs(input, job, field, later = []) {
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
  const missing = asked.filter(item => !given[item.name] && !later.includes(item.name))
  if (missing.length > 0) {
    throw fail('invalid-request', `${field}：作业「${job.name}」每次执行要填${missing.map(item => `「${item.name}」（条件 ${item.name} = ${item.condition}；填法：${item.input}）`).join('')}。用户在作业页或对话里指定过就照用；没指定就先在对话里问用户，不要自己挑`)
  }
  return Object.fromEntries(asked.filter(item => given[item.name]).map(item => [item.name, given[item.name]]))
}

/**
 * `jobOf(ref, field)` turns a task's `job` reference into the snapshot it
 * keeps, or throws. A job's task may leave out the user's words: the panel
 * shows the job.
 */
function parseTask(item, jobOf, field = 'task', later = []) {
  const deliverables = Array.isArray(item?.deliverables)
    ? item.deliverables.map((value, i) => text(value, `${field}.deliverables[${i}]`, { max: 2_000 }))
    : []
  if (deliverables.length === 0) throw fail('invalid-request', `${field} 至少需要一项交付物`)
  const steps = parseSteps(item?.steps, `${field}.steps`)
  const job = item?.job === undefined || item?.job === null || item?.job === '' ? null : jobOf(item.job, `${field}.job`)
  const totalCards = parseCardCounts(item?.totalCards)
  if (!totalCards) throw fail('invalid-request', `${field}.totalCards 是 { 机器名称: 物理总卡数 }`)
  const cards = parseCardCounts(item?.cards)
  if (cards === null) throw fail('invalid-request', `${field}.cards 是 { 机器名称: 张数 }，如 { "194": 1 }`)
  return {
    id: parseId(item?.id, `${field}.id`),
    job,
    inputs: parseInputs(item?.inputs, job, `${field}.inputs`, later),
    // How many of tonight's cards a 夜航 task takes on a machine (set by its schedule); absent = all of them.
    cards,
    ...(Object.keys(totalCards).length ? { totalCards } : {}),
    // Which of the job's goals, and of a table goal which rows, this execution tests; null = all (`scope.js`).
    scope: parseScope(item?.scope, job, `${field}.scope`),
    title: text(item?.title, `${field}.title`, { max: 200 }),
    // A 夜航 plan says why each job runs tonight (a relevant change or a manual addition).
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
}

/** A task's fields as `nightshift_task_save` gives them. */
const TASK_FIELDS = ['job', 'inputs', 'cards', 'totalCards', 'scope', 'title', 'why', 'originalPrompt', 'goal', 'deliverables', 'dependsOn', 'steps', 'limitMinutes', 'limitBasis']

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

/** A member's separate execution of the same job does not fulfill the PR regression list. */
function settleNotRun(entries, tasks) {
  const planned = new Set(tasks.filter(task => !task.orderPool).map(task => task.job?.id).filter(Boolean))
  const seen = new Set()
  return entries.filter(entry => !planned.has(entry.job.id) && !seen.has(entry.job.id) && seen.add(entry.job.id))
}

export const isEnded = plan => plan?.status === 'finished' || plan?.status === 'stopped'

/**
 * A new plan being written: the requirement, a summary, the knowledge-base
 * entries it read (resolved `{ entry, title }`), no tasks yet. `from`, an
 * ended plan, is what it starts from instead: its tasks, what it didn't run.
 * `line`: the line of the Session's plans it continues.
 */
export function newPlan(input, knowledge, { from = null, line = null } = {}) {
  const now = Date.now()
  const id = randomUUID()
  return {
    id,
    line: line ?? from?.line ?? id,
    status: 'writing',
    requirement: text(input?.requirement ?? from?.requirement, 'requirement', { max: 50_000 }),
    summary: text(input?.summary ?? from?.summary, 'summary', { max: 10_000 }),
    knowledge: knowledge ?? from?.knowledge ?? [],
    tasks: structuredClone(from?.tasks ?? []),
    notRun: structuredClone(from?.notRun ?? []),
    // Each task's execution, by id, once it runs.
    states: null,
    // The user asked the Router to wrap this run up early; the Router still owns every task transition.
    earlyFinishRequestedAt: null,
    // The Router paused it at the user's word ({ at, note }): nothing new is dispatched until it resumes.
    pause: null,
    finalReport: null,
    createdAt: now,
    updatedAt: now,
    confirmedAt: null,
    startedAt: null,
    endedAt: null,
  }
}

/** A changed plan that was written, or confirmed, is being written again: the user confirms what runs. */
export function reopen(plan) {
  if (plan.status === 'written' || plan.status === 'confirmed') {
    plan.status = 'writing'
    plan.confirmedAt = null
  }
  plan.updatedAt = Date.now()
}

/** Finished one-off work can be added to. A run with a job's task is filed with the team as it ended. */
export const canContinue = plan => plan?.status === 'finished' && !plan.tasks.some(task => task.job)

/** The finished run goes on, its tasks and results as they are, for a task added to it. */
export function continuePlan(plan) {
  plan.status = 'running'
  plan.endedAt = null
  plan.earlyFinishRequestedAt = null
  plan.pause = null
  delete plan.routerNudge
}

/** A dispatched task, or one with a result, is what it is. */
const settled = state => Boolean(state) && (state.status !== 'pending' || Boolean(state.worker) || state.results.length > 0)

/**
 * Save one task into a plan not ended (`jobOf` resolves its job): a new id
 * appends it, given whole; a known one has the fields given replaced, its job
 * snapshot kept unless given anew. While written, dependencies may name tasks
 * still to come (`finishWriting` checks them); a running plan is whole, so
 * they must exist, dispatched tasks keep their job snapshot and all work already recorded. `reason` is shown on a task changed while running; the inputs
 * named `later` may be missing (`parseInputs`). Returns `{ kind: added | changed, task }`.
 */
export function saveTask(plan, input, jobOf, reason = '', later = []) {
  const running = plan.status === 'running'
  const id = parseId(input?.id, 'id')
  const before = plan.tasks.find(task => task.id === id) ?? null
  const state = running && before ? plan.states[id] : null
  if (state && !['pending', 'running', 'review'].includes(state.status)) throw fail('invalid-state', `任务 ${id} 已结束，不能修改；补验证或重做用新 id 追加任务`)
  const active = settled(state)
  if (active && input.job !== undefined && input.job !== before.job?.id) throw fail('invalid-state', '已下发任务不能更换作业')
  const given = Object.fromEntries(TASK_FIELDS.filter(key => input[key] !== undefined).map(key => [key, input[key]]))
  const merged = before ? { ...before, ...given, id } : { ...given, id }
  if (active) merged.job = before.job
  const task = parseTask(merged, (ref, field) => (before && ref === before.job ? ref : jobOf(ref, field)), `任务 ${id}`, later)
  const tasks = before ? plan.tasks.map(item => (item.id === id ? task : item)) : [...plan.tasks, task]
  if (tasks.length > MAX_TASKS) throw fail('invalid-request', `一个计划最多 ${MAX_TASKS} 项任务`)
  checkGraph(tasks, '任务', { partial: !running })
  if (active) {
    if (JSON.stringify(task.inputs) !== JSON.stringify(before.inputs) || JSON.stringify(task.cards) !== JSON.stringify(before.cards)) {
      throw fail('invalid-state', '已下发任务不能通过修改卡片变更执行输入或资源')
    }
    if (!dependencyState(plan.states, task).met) throw fail('invalid-state', '已下发任务的前置依赖必须已经成功验收')
    for (const step of before.steps) {
      if (state.steps[step.id]?.status !== 'pending' && !task.steps.some(item => item.id === step.id)) {
        throw fail('invalid-state', `子步骤 ${step.id} 已有执行记录，保留原 id；重做请增加新步骤`)
      }
    }
  }
  plan.tasks = tasks
  plan.notRun = settleNotRun(plan.notRun, tasks)
  if (running) {
    const current = state ?? freshTaskRun(task)
    current.steps = Object.fromEntries(task.steps.map(step => [step.id, current.steps[step.id] ?? freshStepRun()]))
    current.amendment = { kind: before ? 'changed' : 'added', reason, at: Date.now() }
    current.updatedAt = current.amendment.at
    const flow = given.steps && JSON.stringify(task.steps) !== JSON.stringify(before?.steps) ? `；步骤：${task.steps.map(step => step.title).join(' → ')}` : ''
    ;(current.events ??= []).push({ kind: current.amendment.kind, label: before ? '修改任务' : '追加任务', text: reason + flow, at: current.updatedAt })
    plan.states[id] = current
  }
  reopen(plan)
  return { kind: before ? 'changed' : 'added', task }
}

/** Take a task out of a plan not ended; while running only one never dispatched, and none another depends on. */
export function removeTask(plan, id) {
  const running = plan.status === 'running'
  const task = plan.tasks.find(item => item.id === id)
  if (!task) throw fail('unknown-task', `计划里没有任务 ${id}`)
  if (running && settled(plan.states[id])) throw fail('invalid-state', `任务 ${id} 已经下发过，不能删除；本轮不做就用 nightshift_skip`)
  const tasks = plan.tasks.filter(item => item.id !== id)
  checkGraph(tasks, '任务', { partial: !running })
  plan.tasks = tasks
  if (running) delete plan.states[id]
  reopen(plan)
  return task
}

/**
 * The Router says the plan is written (`nightshift_plan_done`), giving what
 * it may change of the whole: the requirement, the summary, the knowledge
 * (resolved), the jobs a 夜航 doesn't run (joining those noted, the latest of
 * a job winning). The whole is checked here: some task, every dependency
 * known. A confirmed plan given nothing new stays confirmed.
 */
export function finishWriting(plan, input, knowledge, jobOf) {
  if (plan.status === 'running') throw fail('invalid-state', '本轮正在执行：执行中追加或修改任务直接生效，不用 nightshift_plan_done')
  const fields = ['requirement', 'summary', 'notRun'].filter(key => input?.[key] !== undefined)
  if (plan.status === 'confirmed' && fields.length === 0 && knowledge === undefined) return plan
  if (input?.requirement !== undefined) plan.requirement = text(input.requirement, 'requirement', { max: 50_000 })
  if (input?.summary !== undefined) plan.summary = text(input.summary, 'summary', { max: 10_000 })
  if (knowledge !== undefined) plan.knowledge = knowledge
  if (input?.notRun !== undefined) plan.notRun = [...parseNotRun(input.notRun, jobOf), ...plan.notRun]
  if (plan.tasks.length === 0) throw fail('invalid-state', '计划里还没有任务：先用 nightshift_task_save 逐个存')
  checkGraph(plan.tasks, '任务')
  plan.notRun = settleNotRun(plan.notRun, plan.tasks)
  plan.status = 'written'
  plan.confirmedAt = null
  plan.updatedAt = Date.now()
  return plan
}

/**
 * Plans (and archived runs' plans) from before tasks had their own job carry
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
    // Cards were once named on the task; now it says how many, and they are chosen at dispatch.
    task.cards ??= Object.fromEntries(Object.entries(task.machineCards ?? {}).map(([name, list]) => [name, list.length]))
    delete task.machineCards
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

/**
 * A Session record from when a plan had versions and its runs were kept apart
 * (state v3): a draft was a whole plan waiting for the user, so it is
 * written; a confirmed plan stays confirmed; its run, going or ended, becomes
 * the plan's execution. Changes the record in place.
 */
export function upgradeRecord(record) {
  const { run } = record
  upgradePlan(record.plan)
  upgradeRun(run)
  const ran = run && record.plan && run.plan.id === record.plan.id && run.plan.version === record.plan.version
  const base = run?.status === 'running' || ran ? run.plan : record.plan
  if (base) {
    const { version: _version, changes: _changes, status, ...rest } = base
    record.plan = { ...rest, line: base.id, status: status === 'draft' ? 'written' : 'confirmed', states: null, finalReport: null, updatedAt: base.createdAt ?? Date.now(), startedAt: null, endedAt: null }
    if (run?.status === 'running' || ran) Object.assign(record.plan, { status: run.status, states: run.tasks, finalReport: run.finalReport ?? null, startedAt: run.startedAt, endedAt: run.endedAt, id: run.id })
    for (const state of Object.values(record.plan.states ?? {})) if (state.amendment) delete state.amendment.version
  }
  if (record.night?.update) record.night.update = { at: record.night.update.at }
  delete record.run
  delete record.runCount
  return record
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
    events: [],
    /** Router acceptance or skip note. */
    review: null,
    /** Results by goal name, the latest report of each: { status, value, number, note, at }. */
    goals: {},
    /** Measured code: { branch, commit, committedAt, ascend?, at }, or null. */
    revision: null,
    /** A 夜航 task's cards, given it at dispatch: { machine: [label] }, or null. */
    cards: null,
    error: null,
    startedAt: null,
    updatedAt: null,
  }
}

/** A confirmed plan begins: every task is pending. */
export function beginPlan(plan) {
  plan.status = 'running'
  plan.states = Object.fromEntries(plan.tasks.map(task => [task.id, freshTaskRun(task)]))
  plan.startedAt = Date.now()
  plan.updatedAt = plan.startedAt
}

/**
 * An ended plan as the run record the ledger keeps (`runs/<id>.json`): what
 * it ran, each task's execution, the final report. The plan's id is the run's.
 */
export function toRun(plan) {
  const { states, finalReport, startedAt, endedAt, status, routerNudge: _nudge, ...definition } = plan
  return { id: plan.id, status, plan: definition, tasks: states, finalReport, startedAt, endedAt }
}

export const runningPlan = record => (record?.plan?.status === 'running' ? record.plan : null)

/**
 * discuss → writing → review → ready → running → accepting → done | stopped.
 */
export function stageOf(record) {
  const { plan } = record
  if (!plan) return 'discuss'
  switch (plan.status) {
    case 'writing': return 'writing'
    case 'written': return 'review'
    case 'confirmed': return 'ready'
    case 'submitted': return 'submitted'
    case 'running':
      return Object.values(plan.states).some(task => task.status === 'pending' || task.status === 'running') ? 'running' : 'accepting'
    case 'finished': return 'done'
    default: return 'stopped'
  }
}

export function latestResult(taskRun) {
  return taskRun.results.at(-1) ?? null
}

/** Every distinct lesson the plan's Workers reported, across all result versions. */
export function runLessons(plan) {
  const seen = new Set()
  return plan.tasks.flatMap(definition => (plan.states[definition.id]?.results ?? [])
    .flatMap(result => result.lessons ?? [])
    .filter(lesson => !seen.has(lesson) && seen.add(lesson))
    .map(lesson => ({ taskId: definition.id, title: definition.title, lesson })))
}

/**
 * Where a task's dependencies stand among the plan's task states: met once
 * each is accepted as done; broken by one that was skipped or accepted as
 * failed or blocked, which leaves the task for the Router to skip.
 */
export function dependencyState(states, definition) {
  const broken = definition.dependsOn.filter(id => {
    const task = states[id]
    return task.status === 'skipped' || (task.status === 'accepted' && latestResult(task)?.kind !== 'done')
  })
  const met = broken.length === 0 && definition.dependsOn.every(id => states[id].status === 'accepted')
  return { met, broken }
}

export function taskDefinition(plan, taskId) {
  const definition = plan.tasks.find(task => task.id === taskId)
  if (!definition) throw fail('unknown-task', `计划里没有任务 ${taskId}`)
  return definition
}

/** How many tasks stand where, from their states by id. */
export function countTasks(states) {
  const counts = { total: 0, pending: 0, running: 0, review: 0, accepted: 0, skipped: 0, cancelled: 0, failed: 0, blocked: 0 }
  for (const task of Object.values(states ?? {})) {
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
export function parseGoalResults(input, goals, previous = null) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input) || input.length > 100) throw fail('invalid-request', 'goals 必须是最多 100 项的数组')
  if (input.length === 0) return []
  if (!goals) throw fail('invalid-request', 'goals：这项任务没有归入作业，没有目标可以汇报')
  checkGoalNames([...new Set(input.map((item, index) => text(item?.name, `goals[${index}].name`, { max: 80 })))], goals)
  const results = input.map((item, index) => {
    const field = `goals[${index}]`
    const goal = goals.find(entry => entry.name === String(item.name).trim())
    if (isTableGoal(goal)) {
      const before = previous?.[goal.name]?.rows
      if (item.status === 'untested' && item.rows === undefined && before && Object.keys(before).length) {
        // Previously validated rows can span several 200-row progress reports.
        const note = clip(String(item.note ?? '').trim(), 2_000)
        const rows = Object.fromEntries(Object.entries(before).map(([id, { key }]) => [id, { key, status: 'untested', values: {}, note }]))
        return { name: goal.name, ...tableHead(rows), number: null, note, rows }
      }
      return parseTableResult(item, goal, field)
    }
    const status = String(item?.status ?? '').trim()
    if (!GOAL_STATUSES.includes(status)) throw fail('invalid-request', `${field}.status 只能是 ${GOAL_STATUSES.join(' / ')}`)
    const number = item?.number === undefined || item?.number === null || item?.number === '' ? null : Number(item.number)
    if (number !== null && !Number.isFinite(number)) throw fail('invalid-request', `${field}.number 必须是数值`)
    return {
      name: text(item?.name, `${field}.name`, { max: 80 }),
      status,
      value: status === 'untested' ? '未测成' : text(item?.value, `${field}.value`, { max: 300 }),
      number: status === 'untested' ? null : number,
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
    if (!isOpen(goal) && !known.has(id)) throw fail('unknown-goal', `${at}.key：「${goal.name}」没有「${id}」这一行。它的行有：${[...known].map(name => `「${name}」`).join('')}。确实是新的一行，先用 nightshift_job_save 加进这个作业的 cases`)
    const status = String(row?.status ?? '').trim()
    if (!GOAL_STATUSES.includes(status)) throw fail('invalid-request', `${at}.status 只能是 ${GOAL_STATUSES.join(' / ')}`)
    const values = {}
    for (const [name, raw] of Object.entries(row?.values ?? {})) {
      if (!metrics.has(name)) throw fail('unknown-goal', `${at}.values：「${goal.name}」没有指标「${name}」。它的指标有：${goal.metrics.map(metric => `「${metric.name}」`).join('')}`)
      const number = raw === null || raw === '' ? null : Number(raw)
      if (number !== null && !Number.isFinite(number)) throw fail('invalid-request', `${at}.values.${name} 必须是数值`)
      values[name] = number
    }
    rows[id] = { key, status, values: status === 'untested' ? {} : values, note: clip(String(row?.note ?? '').trim(), 2_000) }
  })
  const ordered = Object.fromEntries(orderedIds(goal, [rows]).filter(id => rows[id]).map(id => [id, rows[id]]))
  return { name: goal.name, ...tableHead(ordered), number: null, note: clip(String(item?.note ?? '').trim(), 8_000), rows: ordered }
}

function repositoryRevision(input, field) {
  if (input == null) return null
  if (typeof input !== 'object' || Array.isArray(input)) throw fail('invalid-request', `${field} 必须是 { branch, commit, committedAt }`)
  const commit = text(input.commit, `${field}.commit`, { max: 80, optional: true })
  if (!commit) return null
  const time = input.committedAt
  const committedAt = time == null || time === '' ? null : typeof time === 'number' ? new Date(time).getTime() : Date.parse(String(time))
  if (committedAt !== null && !Number.isFinite(committedAt)) throw fail('invalid-request', `${field}.committedAt 必须是 ISO 时间（如 git log -1 --format=%cI 的输出）`)
  return { branch: text(input.branch, `${field}.branch`, { max: 200, optional: true }), commit, committedAt }
}

/** The primary repository retains the legacy shape. Either repository may be absent. */
export function parseRevision(input) {
  const primary = repositoryRevision(input, 'revision')
  const ascend = repositoryRevision(input?.ascend, 'revision.ascend')
  if (!ascend) return primary
  return { ...(primary ?? { branch: '', commit: '', committedAt: null }), ascend }
}

export const revisionKey = code => JSON.stringify([code?.commit || null, code?.ascend?.commit || null])

// A table/task has a shared revision only when all of its evidence agrees.
// Missing fields are pending the first code report; null is permanently unknown.
function commonRevision(items, fallback = null, requireSingle = false) {
  const revisions = new Map()
  for (const item of items) {
    const code = evidenceRevision(item, fallback)
    revisions.set(revisionKey(code), code)
  }
  if (revisions.size < 2) return revisions.size ? revisions.values().next().value : fallback
  if (requireSingle) throw fail('invalid-request', '结果包含不同版本或未知版本；请在 goals 中指定要更正的目标或表格行，并给出 revision')
  return null
}

/** Resolve legacy and still unversioned measurements before a change of Worker or assignment. */
export function freezeEvidence(task, fallback = task.revision ?? null) {
  for (const result of Object.values(task.goals ?? {})) {
    if (!result.rows) result.revision = evidenceRevision(result, fallback)
    else {
      const rows = Object.values(result.rows)
      for (const row of rows) row.revision = evidenceRevision(row, evidenceRevision(result, fallback))
      result.revision = commonRevision(rows)
    }
  }
}

function measurements(task) {
  return Object.values(task.goals ?? {}).flatMap(result => result.rows ? Object.values(result.rows) : [result])
}

/** Corrections without a code keep each old measurement's version. A code alone
 * corrects a single-version task; with goals it applies only to the supplied cells. */
export function correctEvidence(task, results, revision, at = Date.now()) {
  freezeEvidence(task)
  const code = revision ? { ...revision, at } : null
  if (code && !results.length) {
    const items = measurements(task)
    commonRevision(items, null, true)
    for (const item of items) item.revision = code
    freezeEvidence(task)
  }
  mergeEvidence(task, results, at, before => code ?? evidenceRevision(before, task.revision))
  task.revision = commonRevision(measurements(task), code ?? task.revision ?? null)
}

/** Worker reports are incremental. A later code declaration never relabels already bound evidence. */
export function applyGoals(taskRun, results, revision, at = Date.now()) {
  if (revision) {
    const code = { ...revision, at }
    freezeEvidence(taskRun, taskRun.revision ?? code)
    taskRun.revision = code
  }
  mergeEvidence(taskRun, results, at, () => taskRun.revision ?? undefined)
}

function mergeEvidence(task, results, at, revisionFor) {
  task.goals ??= {}
  for (const { name, ...result } of results) {
    const before = task.goals[name]
    if (!result.rows) {
      task.goals[name] = { ...result, at, revision: revisionFor(before) }
      continue
    }
    const rows = { ...before?.rows }
    for (const [id, row] of Object.entries(result.rows)) rows[id] = { ...row, revision: revisionFor(rows[id]) }
    const cells = Object.values(rows)
    const revision = cells.some(row => row.revision === undefined) ? undefined : commonRevision(cells)
    task.goals[name] = { ...result, ...tableHead(rows), rows, note: result.note || before?.note || '', at, revision }
  }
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
  const seen = new Set()
  for (const { stepId, status } of steps) {
    if (seen.has(stepId)) throw fail('invalid-request', `子步骤 ${stepId} 重复汇报，请只报最新状态`)
    seen.add(stepId)
    const prior = taskRun.steps[stepId]?.status
    if (prior && prior !== 'pending' && (status === 'pending' || (prior !== 'running' && status !== prior))) {
      throw fail('invalid-state', `不能重置已执行步骤 ${stepId}，请联系 Router 为重做增加新节点`)
    }
  }
  if (kind !== 'progress') {
    // Check the merged state before committing any part of this report.
    const updates = new Map(steps.map(step => [step.stepId, step.status]))
    const unfinished = []
    for (const { id } of definition.steps) {
      const status = updates.get(id) ?? taskRun.steps[id]?.status ?? 'pending'
      if (status === 'pending' || status === 'running') unfinished.push(`${id}（${status}）`)
    }
    if (unfinished.length) {
      throw fail('invalid-request', `本次报告未保存：子步骤尚未结束：${unfinished.join('、')}。请在 steps 中如实补报 done、failed、blocked 或 skipped（未执行的注明跳过原因），连同本次完整结果重新提交。`)
    }
  }
  const goalResults = parseGoalResults(input?.goals, goals, taskRun.goals)
  // A Worker reports what its task's scope covers; the Router may still record more at acceptance.
  checkInScope(goalResults, definition.scope ?? null)
  const revision = parseRevision(input?.revision)
  const at = Date.now()
  applyGoals(taskRun, goalResults, revision, at)
  for (const update of steps) {
    const previous = taskRun.steps[update.stepId] ?? freshStepRun()
    if (previous.status === update.status && previous.endedAt) continue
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
    goals: structuredClone(taskRun.goals),
    revision: structuredClone(taskRun.revision ?? null),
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

/** Wall time through the last real report, including retries, excluding final review. */
export function measuredTaskMs(task) {
  const end = task.results.findLast(item => !item.synthetic)?.at
  return Number.isFinite(task.startedAt) && Number.isFinite(end) && end >= task.startedAt ? end - task.startedAt : null
}

export function measuredStepMs(step) {
  return Number.isFinite(step?.startedAt) && Number.isFinite(step.endedAt) && step.endedAt >= step.startedAt ? step.endedAt - step.startedAt : null
}

/**
 * The ledger row of an ended run record (`toRun`); the full run lives in its own file. `tasks`
 * keeps each task's job, its accepted goal results and revision, and each
 * task's and step's outcome and duration, so the executions of one job can be
 * compared without reading runs back.
 */
export function summarizeRun(run, sessionId = null) {
  return {
    runId: run.id,
    sessionId,
    // The plan's line: a task under no job is compared with the same task of it.
    planId: run.plan.line ?? run.plan.id,
    summary: run.plan.summary,
    status: run.status,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    counts: countTasks(run.tasks),
    hasFinalReport: Boolean(run.finalReport),
    // Each task filed under a job is one execution of it; rows from before have a job's tasks as one.
    taskExecutions: true,
    tasks: run.plan.tasks.map(definition => {
      const task = run.tasks[definition.id]
      // Only what the Router accepted is filed under the job.
      const accepted = task.status === 'accepted'
      const evidence = { goals: accepted ? structuredClone(task.goals ?? {}) : {}, revision: accepted ? task.revision ?? null : null }
      freezeEvidence(evidence)
      return {
        id: definition.id,
        title: definition.title,
        jobId: definition.job?.id ?? null,
        jobVersion: definition.job?.version ?? null,
        inputs: definition.inputs ?? {},
        // The cards it was given at dispatch.
        machineCards: task.cards ?? {},
        scope: definition.scope ?? null,
        goals: evidence.goals,
        revision: commonRevision(measurements(evidence), evidence.revision),
        status: task.status,
        outcome: latestResult(task)?.kind ?? null,
        ms: measuredTaskMs(task),
        steps: definition.steps.map(step => {
          const state = task.steps[step.id]
          return {
            id: step.id,
            title: step.title,
            status: state?.status ?? 'pending',
            ms: measuredStepMs(state),
          }
        }),
      }
    }),
  }
}

// ---------------------------------------------------------- time limits

/**
 * When a running step or the current work request is due: the Router's latest extension of this attempt, else its
 * start plus the plan's limit. A task without its own limit gets the sum of
 * its steps' limits. Null when it isn't timed.
 */
export function deadlineOf(definition, taskRun, step = null) {
  const startedAt = step ? taskRun.steps[step.id]?.startedAt : taskRun.requestedAt ?? taskRun.startedAt
  if (!startedAt) return null
  const stepId = step?.id ?? null
  const extension = taskRun.extensions?.findLast(item => item.stepId === stepId && item.startedAt === startedAt)
  if (extension) return extension.deadline
  const limit = step ? step.limitMinutes : definition.limitMinutes ?? definition.steps.reduce((sum, item) => sum + (item.limitMinutes ?? 0), 0)
  return limit ? startedAt + limit * 60_000 : null
}

export const deadlineKey = (stepId, deadline) => `${stepId ?? '*'}@${deadline}`

/** A running plan's running steps, and running tasks still without a result, past a deadline not yet reported. */
export function overdue(plan, now) {
  const items = []
  for (const definition of plan.tasks) {
    const taskRun = plan.states[definition.id]
    if (taskRun.status !== 'running') continue
    const candidates = definition.steps.filter(step => taskRun.steps[step.id]?.status === 'running')
    candidates.push(null)
    for (const step of candidates) {
      const deadline = deadlineOf(definition, taskRun, step)
      if (!deadline || now < deadline || taskRun.alerted?.[deadlineKey(step?.id, deadline)]) continue
      const startedAt = step ? taskRun.steps[step.id].startedAt : taskRun.requestedAt ?? taskRun.startedAt
      items.push({ definition, step, startedAt, deadline })
    }
  }
  return items
}

// Only a formal request counts. Older persisted plans recorded that request as a follow-up.
function wrapUpRequest(task, since) {
  if (task.wrapUp) return task.wrapUp // A later plan-wide stop does not invalidate a task request.
  return since ? task.followups?.find(item => item.at >= since) : null
}

export function wrapUpReport(task, since) {
  const asked = wrapUpRequest(task, since)
  const result = latestResult(task)
  if (!result || !asked || result.at < asked.at) return null
  return asked === task.wrapUp && result.wrapUpId !== asked.id ? null : result
}

/**
 * What the Router owes a running plan, as task definitions: results to
 * review, tasks to dispatch (dependencies met), tasks to skip (a dependency
 * didn't succeed), and `closed` once every task is accepted or skipped.
 * After the user asked to finish early (`earlyFinishRequestedAt`) nothing is
 * to dispatch, every pending task is to skip, and the running ones without
 * a wrap-up request are to wrap up (`toWrapUp`).
 * While the Router has paused it (`pause`) nothing is to dispatch either.
 */
export function owedOf(plan) {
  const early = plan.earlyFinishRequestedAt ?? null
  const paused = Boolean(plan.pause)
  const tasks = plan.tasks.map(definition => ({ definition, task: plan.states[definition.id] }))
  const pick = test => tasks.filter(test).map(({ definition }) => definition)
  return {
    review: pick(({ task }) => task.status === 'review'),
    stopped: pick(({ task }) => task.status === 'running' && task.attention),
    dispatchable: early || paused ? [] : pick(({ definition, task }) => task.status === 'pending' && dependencyState(plan.states, definition).met),
    toSkip: pick(({ definition, task }) => task.status === 'pending' && (Boolean(early) || dependencyState(plan.states, definition).broken.length > 0)),
    toWrapUp: early ? pick(({ task }) => task.status === 'running' && !wrapUpRequest(task, early)) : [],
    closed: tasks.every(({ task }) => task.status === 'accepted' || task.status === 'skipped'),
  }
}

/**
 * What the Router owes a running plan (`owedOf`, dispatching only while
 * nothing runs, or a 夜航's those its schedule puts at now, `due` ids), and
 * since when nothing has changed. Null when the Router is only waiting on
 * Workers, or, paused, on the user (a closed plan's report waits too).
 */
export function routerPending(plan, due = null) {
  const owed = owedOf(plan)
  const tasks = plan.tasks.map(definition => ({ definition, task: plan.states[definition.id] }))
  const dispatchable = due ? owed.dispatchable.filter(definition => due.includes(definition.id)) : tasks.some(({ task }) => task.status === 'running') ? [] : owed.dispatchable
  if (!owed.stopped.length && owed.review.length === 0 && dispatchable.length === 0 && owed.toSkip.length === 0 && owed.toWrapUp.length === 0 && !(owed.closed && !plan.pause)) return null
  const since = Math.max(plan.startedAt, plan.earlyFinishRequestedAt ?? 0, ...tasks.flatMap(({ task }) => [
    task.updatedAt ?? 0,
    task.review?.at ?? 0,
    task.results.at(-1)?.at ?? 0,
    task.followups?.at(-1)?.at ?? 0,
    task.extensions?.at(-1)?.at ?? 0,
  ]))
  return { since, ...owed, dispatchable }
}
