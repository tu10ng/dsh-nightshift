import { randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'

import { writeAtomic } from './atomic.js'
import { correctEvidence, fail, latestResult, parseGoalResults, parseRevision, summarizeRun, text, upgradeRun } from './model.js'
import { foldLatest, isTableGoal, parseKey, rowId } from './table-goal.js'
import { SERVICE, applies, blanksOf, orderValues } from './conditions.js'

/**
 * The cross-Session ledger: jobs, the team's goals and every ended run, whichever Session ran it.
 *
 * - `jobs.json`: the jobs. A job is one place the code is tested: its
 *   conditions (服务 = 订单服务, 机器 = xxx 2机, 分支 = main…) are what it is,
 *   no two live jobs share them, and it is called by their values
 *   (订单服务 · xxx 2机 · main). Besides them it has a free Markdown document
 *   (what is particular to testing under these conditions) and the rows it
 *   tests of the team's table goals (`cases`, by goal: its own, never another
 *   job's, as 服务1 and 服务2 test 性能 with their own parameters). Every save bumps
 *   `version` and keeps the version it replaced in `jobs/<id>/<version>.json`.
 *   A job no longer tested is archived (`archivedAt`): out of the Routers'
 *   reach and hidden in the table by default, its definition and history
 *   kept, its conditions still taken (no new job is made of them), until
 *   the user takes it back. A job from before had a name, a service and its
 *   own goals: the service became the condition 服务, the name and goals are kept as `old`
 *   for the Router moving them to the team's goals, and an old goal still
 *   counts for the job until a team goal of its name takes over.
 * - `goals.json`: the team's goals, one list for the one code. Every job has
 *   every goal that applies to it (`when`: feature values a job's conditions
 *   must have; none, every job), so a goal added with one job in mind reaches
 *   the others. A goal says what to find out (plain: one result; table: key
 *   columns and metrics, each job listing its rows) and how to test it and
 *   fill its result (`doc`).
 * - `features.json`: the features conditions are named after (服务, 机器, 分支…),
 *   shared by every job with a condition of that name. A feature may take an
 *   input at each execution (`input`, how to fill it): a job with
 *   机器 = xxx 2机 is told at each execution which two machines, so another
 *   machine is not another job and no address is written into the job. A
 *   feature may follow others (`when`, as a goal does): 通信方式 is for
 *   形态 = 分布式 alone, so every job it applies to has it and no other job
 *   does (`misfits`). A feature some live job has, every live job has (where
 *   its `when` applies), unless it says what a job without it is (`blank`:
 *   特性a not written is 特性a 关, shown empty, told to the Worker), and then
 *   that value is never written (one meaning, one way); the first job to have one, or a feature made after jobs, has
 *   the others given a value (`fill_value`). A value of a feature may go only with some conditions
 *   (`valueWhen`, a `when` per value): 机器 = xxx 特殊 only for
 *   服务 = 订单服务, 服务 = 库存服务 only on 机器 = xxx 单机; a job with that
 *   value has them, while the jobs they name may have other values. A feature marked `inGroup` (组内对比: 形态, 通信方式)
 *   is what jobs are compared across: jobs alike in every other condition are
 *   one group in the job table, sorted by these last and foldable.
 * - `declined.json`: combinations the team doesn't want as jobs, each some
 *   conditions and why (商城前端 on xxx 2机: it only deploys on one machine).
 *   A combination of the values the jobs use (`gaps`) that one covers is no
 *   job to add; one covering every condition is that one job, fewer are a
 *   rule. No live job is one a declined combination covers.
 * - `runs/index.json`: one row per ended run (`summarizeRun`), newest last, tagged with
 *   the Session that ran it; each of its tasks carries its job (null = 其他) and
 *   the goal results accepted for it, by goal name. Full runs stay in `runs/<runId>.json`.
 *
 * A job's execution is one task of it in one run (`executionsOf`): a run may
 * test a job twice (the image's own code, then the new code), each task its own
 * execution, reviewed and filed apart. A job's history is read off the rows,
 * never stored apart. The Host files a task under whatever job the plan
 * names for it; it never guesses one, and it checks names only against what
 * exists, the way it checks task ids. Each job, and 其他, keeps its latest
 * MAX_PER_JOB runs.
 */

const VERSION = 3
const MAX_PER_JOB = 100
const MAX_JOBS = 500
const MAX_CHANGES = 20
const MAX_CONDITIONS = 20
const MAX_CASES = 200
const MAX_KEYS = 10
const MAX_METRICS = 20
const MAX_FEATURES = 200
const MAX_TEAM_GOALS = 200
const MAX_WHEN = 20
const MAX_VALUES = 50
const MAX_DECLINED = 500
const MAX_VALUE_RULES = 100
/** Combinations without a job listed at most; the count says how many more. */
const MAX_GAPS = 200
/** Combinations looked at at most, however many values the features have. */
const MAX_COMBINATIONS = 20_000
export { SERVICE }

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (cause) {
    if (cause?.code === 'ENOENT') return null
    throw cause
  }
}

/**
 * A job from an older layout gets the fields it lacks: its description becomes
 * the document; from before a job was its conditions, its service becomes the
 * condition 服务 and its name and goals are kept as `old`.
 */
function upgrade(job) {
  let conditions = Array.isArray(job.conditions) ? job.conditions : []
  const service = String(job.service ?? '').trim()
  if (service && !conditions.some(item => item.name === SERVICE)) conditions = [{ name: SERVICE, value: service }, ...conditions]
  const old = job.old ?? (job.name !== undefined ? { name: String(job.name), goals: Array.isArray(job.goals) ? job.goals : [] } : null)
  return {
    id: job.id,
    conditions,
    doc: job.doc ?? job.description ?? '',
    cases: job.cases && typeof job.cases === 'object' && !Array.isArray(job.cases) ? job.cases : {},
    version: job.version ?? 1,
    changes: Array.isArray(job.changes) ? job.changes : [],
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    // Archiving was 删除 before; a job deleted then is archived now, and the wiki page keeps the old name.
    archivedAt: job.archivedAt ?? job.deletedAt ?? null,
    old,
  }
}

/** Conditions in one line, order-free: what a job is. */
const conditionKey = conditions => conditions.map(item => `${item.name}=${item.value}`).sort().join('\n')
const conditionText = job => (job.conditions.length ? job.conditions.map(item => `${item.name} = ${item.value}`).join('，') : '无条件')
/** What a job is called: its conditions' values, 订单服务 · xxx 2机 · main. */
export const jobLabel = conditions => (conditions.length ? conditions.map(item => item.value).join(' · ') : '（无条件）')

/** Which jobs a goal or feature applies to, in words. */
export const whenText = when => (when?.length ? `${when.map(rule => `${rule.name} 为 ${rule.values.join(' 或 ')}`).join('，并且 ')} 的作业` : '所有作业')

/** A 适用条件 in short: 服务 = 订单服务 或 库存服务，机器 = xxx 单机. */
export const whenShort = when => when.map(rule => `${rule.name} = ${rule.values.join(' 或 ')}`).join('，')

/** Whether a declined combination covers these conditions: they have every condition it names. */
const covers = (declined, conditions) => declined.conditions.every(rule => conditions.some(item => item.name === rule.name && item.value === rule.value))
const coveringOf = (list, conditions) => list.find(item => covers(item, conditions)) ?? null

/**
 * The combinations of the values live jobs use that have no job, that no
 * declined combination covers and that fit the features' rules (no
 * 集中式 with a 通信方式, no xxx 特殊 but for 订单服务), in the table's
 * order: every condition name some live job has (oldest jobs' first), each
 * with every value it
 * takes in any live job, and leaving it out where some live job does
 * (特性a off), in its feature's order (`orderValues`). Combinations are cut short as soon as a rule rules them out,
 * so a rule spares the work of all it covers; an archived job's combination
 * has its job. Each with the live job closest to it (most values alike, then
 * oldest). `total` counts past `MAX_GAPS`; `cut` says `MAX_COMBINATIONS`
 * stopped the count.
 */
function gapsOf(jobs, declined, features) {
  const live = jobs.filter(job => !job.archivedAt).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  const names = []
  const values = new Map()
  for (const job of live) {
    for (const item of job.conditions) {
      if (!values.has(item.name)) {
        names.push(item.name)
        values.set(item.name, [])
      }
      if (!values.get(item.name).includes(item.value)) values.get(item.name).push(item.value)
    }
  }
  // A name some job leaves out has that as one more of its values.
  for (const name of names) if (live.some(job => !job.conditions.some(item => item.name === name))) values.get(name).push(null)
  for (const name of names) values.set(name, orderValues(values.get(name), features.find(feature => feature.name === name)))
  const inUse = new Set(names)
  const have = new Set(jobs.map(job => conditionKey(job.conditions)))
  const gaps = []
  let total = 0
  let looked = 0
  const visit = (at, conditions) => {
    if (looked++ >= MAX_COMBINATIONS) return false
    if (coveringOf(declined, conditions) || misfits(features, conditions, { inUse, known: new Set(names.slice(0, at)) }).length) return true
    if (at < names.length) return values.get(names[at]).every(value => visit(at + 1, value === null ? conditions : [...conditions, { name: names[at], value }]))
    const key = conditionKey(conditions)
    if (!conditions.length || have.has(key)) return true
    total += 1
    if (gaps.length >= MAX_GAPS) return true
    const alike = job => job.conditions.filter(item => conditions.some(other => other.name === item.name && other.value === item.value)).length
    const nearest = live.reduce((best, job) => (!best || alike(job) > alike(best) ? job : best), null)
    gaps.push({ conditions, nearest: nearest?.id ?? null })
    return true
  }
  const cut = !visit(0, [])
  return { gaps, total, cut }
}

/** A team goal as a job has it: its definition, without the bookkeeping; a table with the job's own rows. */
const asJobGoal = ({ changes: _changes, createdAt: _createdAt, updatedAt: _updatedAt, ...goal }, job) => (isTableGoal(goal) ? { ...goal, cases: job.cases?.[goal.name] ?? [] } : goal)

/**
 * Rows a team goal listed, from before they were each job's own: every job it
 * applies to that lists none of its own takes them, and the goal lets them go.
 */
function spreadCases(goals, jobs) {
  for (const goal of goals) {
    if (goal.cases === undefined) continue
    if (isTableGoal(goal) && goal.cases.length) {
      for (const job of jobs) if (applies(goal, job.conditions) && !job.cases[goal.name]) job.cases[goal.name] = goal.cases
    }
    delete goal.cases
  }
}

/** An archived job merged into another (its executions moved there), not one the team archived: its last change says so. */
export const isMerged = job => Boolean(job.archivedAt) && String(job.changes?.at(-1)?.note ?? '').startsWith('并入 ')

/**
 * A job as everyone reads it: called by its conditions (`name`), with every
 * team goal that applies to it (a table with its own rows), then the old goals no team goal has taken
 * over yet. `old` stays while some of them are left or another live job has
 * the same conditions (a merge to make), with the goals left; else null.
 */
function present(job, jobs, goals) {
  const left = (job.old?.goals ?? []).filter(goal => !goals.some(item => item.name === goal.name))
  const twin = !job.archivedAt && jobs.some(item => !item.archivedAt && item.id !== job.id && conditionKey(item.conditions) === conditionKey(job.conditions))
  return {
    ...job,
    name: jobLabel(job.conditions),
    merged: isMerged(job),
    goals: [...goals.filter(goal => applies(goal, job.conditions)).map(goal => asJobGoal(goal, job)), ...left],
    old: job.old && (left.length || twin) ? { name: job.old.name, goals: left } : null,
  }
}

/**
 * What a plan keeps of a job: the definition it was planned against, and the
 * inputs its features asked at each execution then (`inputsOf`).
 */
export function jobSnapshot(job, inputs = []) {
  return { id: job.id, name: job.name, version: job.version, conditions: job.conditions, goals: job.goals, inputs }
}

/** The inputs a job is asked at each execution: its conditions whose feature takes one, `{ name, condition, input }`. */
function inputsOf(job, features) {
  return job.conditions.flatMap(item => {
    const feature = features.find(entry => entry.name === item.name)
    return feature?.input ? [{ name: item.name, condition: item.value, input: feature.input }] : []
  })
}

/** The jobs a row's tasks are filed under ('' = 其他), each once. */
const rowKeys = row => [...new Set(row.tasks.map(task => task.jobId ?? ''))]

/** Whether some job has more than one task in a row. */
const hasTwins = row => {
  const ids = row.tasks.map(task => task.jobId).filter(Boolean)
  return new Set(ids).size !== ids.length
}

/**
 * Whether each task of a row is an execution of its own. Rows since a plan may
 * run a job twice say so (`taskExecutions`); before, a job had one task in a
 * run, or, older still, a whole run's tasks were one execution of its job.
 */
const perTask = row => row.taskExecutions === true || !hasTwins(row)

/**
 * Before a job gets another task in a row (filed or merged there): a row where
 * no job has two tasks yet counts each task apart from then on; an older row
 * whose job's tasks were one execution stays so.
 */
function settlePerTask(row) {
  if (row.taskExecutions !== true && !hasTwins(row)) row.taskExecutions = true
}

/**
 * One job's executions in a row, in the plan's order: each task of it
 * (`executionId` runId/taskId), or in older rows its tasks as one, goals merged, first revision.
 */
function executionsOf(row, jobId) {
  const tasks = row.tasks.filter(task => task.jobId === jobId)
  if (tasks.length === 0) return []
  const { tasks: _all, ...head } = row
  return (perTask(row) ? tasks.map(task => [task]) : [tasks]).map(group => {
    const goals = {}
    const revision = group.every(task => task.revision?.commit === group[0].revision?.commit) ? group[0].revision ?? null : null
    for (const task of group) {
      for (const [name, result] of Object.entries(task.goals ?? {})) {
        goals[name] = result.revision === undefined ? { ...result, revision: task.revision ?? null } : result
      }
    }
    const [first] = group
    return { ...head, executionId: `${row.runId}/${first.id}`, taskId: first.id, jobId, jobVersion: first.jobVersion ?? null, taskIds: group.map(task => task.id), title: first.title, goals, revision, inputs: first.inputs ?? {}, machineCards: first.machineCards ?? {}, scope: first.scope ?? null, tasks: group }
  })
}

/** Named entries, names unique within the list. */
function namedList(input, field, max, read) {
  if (!Array.isArray(input) || input.length > max) throw fail('invalid-request', `${field} 必须是最多 ${max} 项的数组`)
  const seen = new Set()
  return input.map((item, index) => {
    const entry = read(item, `${field}[${index}]`)
    if (seen.has(entry.name)) throw fail('invalid-request', `${field} 里「${entry.name}」重复`)
    seen.add(entry.name)
    return entry
  })
}

const parseConditions = input => namedList(input, 'conditions', MAX_CONDITIONS, (item, field) => ({
  name: text(item?.name, `${field}.name`, { max: 40 }),
  value: text(item?.value, `${field}.value`, { max: 300 }),
}))

/**
 * A table goal's listed rows (`cases`), in order, none twice. A row is an
 * object of key values; with one key column a plain string will do.
 */
function parseRows(goal, raw, field) {
  if (!Array.isArray(raw) || raw.length > MAX_CASES) throw fail('invalid-request', `${field} 必须是最多 ${MAX_CASES} 行的数组`)
  const cases = raw.map((entry, index) => parseKey(goal, entry, `${field}[${index}]`))
  const ids = cases.map(key => rowId(goal, key))
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index)
  if (repeated) throw fail('invalid-request', `${field} 里「${repeated}」重复`)
  return cases
}

/**
 * A goal: plain (one result), or a table (`kind: 'table'`): rows identified by
 * their `keys` columns together, columns its `metrics`; each job lists its
 * rows, `open` whether others are taken too (always, when a job lists none).
 */
function readGoal(item, field = '') {
  const prefix = field ? `${field}.` : ''
  const goal = { name: text(item?.name, `${prefix}name`, { max: 80 }), note: text(item?.note, `${prefix}note`, { max: 1_000, optional: true }) }
  const kind = String(item?.kind ?? '').trim()
  if ((!kind || kind === 'plain') && item?.degradation && Object.keys(item.degradation).length) throw fail('invalid-request', `${prefix}degradation：劣化只用于表格目标（改成普通目标时一起写 degradation: {}）`)
  if (!kind || kind === 'plain') return goal
  if (kind !== 'table') throw fail('invalid-request', `${prefix}kind 只能是 plain 或 table`)
  if (!Array.isArray(item.keys) || item.keys.length === 0) throw fail('invalid-request', `${prefix}keys：表格目标要列出 key 列（合起来确定一行的那几列，如 并发、输入长度）`)
  const keys = namedList(item.keys, `${prefix}keys`, MAX_KEYS, (column, at) => ({ name: text(column?.name ?? column, `${at}.name`, { max: 40 }) }))
  if (!Array.isArray(item.metrics) || item.metrics.length === 0) throw fail('invalid-request', `${prefix}metrics：表格目标要列出指标`)
  const metrics = namedList(item.metrics, `${prefix}metrics`, MAX_METRICS, (metric, at) => {
    const better = String(metric?.better ?? '').trim()
    if (better && better !== 'lower' && better !== 'higher') throw fail('invalid-request', `${at}.better 只能是 lower 或 higher`)
    return { name: text(metric?.name, `${at}.name`, { max: 40 }), unit: text(metric?.unit, `${at}.unit`, { max: 20, optional: true }), better }
  })
  const clash = metrics.find(metric => keys.some(column => column.name === metric.name))
  if (clash) throw fail('invalid-request', `${field || '目标'}：「${clash.name}」不能既是 key 列又是指标`)
  const degradation = readDegradation(item.degradation, metrics, `${prefix}degradation`)
  return { ...goal, kind: 'table', keys, metrics, open: item.open === true, ...(degradation ? { degradation } : {}) }
}

/**
 * A table goal's 劣化: which job of a group is the base (`base`, values of
 * features marked 组内对比: 形态 = 集中式) and the metrics compared with it,
 * each saying whether lower or higher is better; `threshold`, in percent, how
 * much worse (or better) counts as such (red, or green), 0 for any. None
 * (null, or {}) is no 劣化.
 */
function readDegradation(input, metrics, field) {
  if (input === undefined || input === null || Object.keys(input).length === 0) return null
  const base = parseConditions(input.base ?? [])
  if (base.length === 0) throw fail('invalid-request', `${field}.base：写基准作业的条件，组内对比的特性和它的取值，如 [{ "name": "形态", "value": "集中式" }]`)
  if (!Array.isArray(input.metrics) || input.metrics.length === 0) throw fail('invalid-request', `${field}.metrics：写算劣化的指标名称，如 ["吞吐"]`)
  const names = [...new Set(input.metrics.map((name, index) => text(name, `${field}.metrics[${index}]`, { max: 40 })))]
  for (const name of names) {
    const metric = metrics.find(item => item.name === name)
    if (!metric) throw fail('invalid-request', `${field}.metrics：指标里没有「${name}」（有 ${metrics.map(item => `「${item.name}」`).join('')}）`)
    if (!metric.better) throw fail('invalid-request', `${field}.metrics：指标「${name}」没写越高还是越低越好（better），算不出哪边是劣化：先给它写上`)
  }
  const threshold = input.threshold === undefined || input.threshold === null || input.threshold === '' ? 0 : Number(input.threshold)
  if (!Number.isFinite(threshold) || threshold < 0 || threshold >= 100) throw fail('invalid-request', `${field}.threshold：阈值是百分数，0 到 100 之间（如 5 就是超过 5% 才算劣化），0 是不设`)
  return { base, metrics: names, ...(threshold ? { threshold } : {}) }
}

/**
 * A goal's 劣化 names features marked 组内对比 (`inGroup`): only they differ
 * within a group, so only they pick the base out of it.
 */
function refuseDegradation(goals, features) {
  for (const goal of goals) {
    for (const item of goal.degradation?.base ?? []) {
      const feature = features.find(entry => entry.name === item.name)
      if (!feature?.inGroup) throw fail('invalid-request', `目标「${goal.name}」的劣化以 ${item.name} = ${item.value} 为基准，「${item.name}」${feature ? '要是组内对比的特性' : '要是登记过的特性，并且标为组内对比'}（作业表里只差组内对比特性的作业才是一组，基准在组里找）。${feature ? `先把「${item.name}」标为组内对比（nightshift_feature_save 的 in_group），` : ''}或者改掉这个目标的 degradation（nightshift_goal_save，不要了写 {}）`)
    }
  }
}

/**
 * A job's own rows of the team's table goals, `{ [goal]: rows }`, an empty
 * list for none: each a table goal of the team, with `conditions` one that
 * applies to them, its rows read against its key columns.
 */
function parseJobCases(input, goals, conditions = null) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw fail('invalid-request', 'cases 是一个对象：{ "表格目标名称": [行, …] }')
  return Object.fromEntries(Object.entries(input).map(([name, raw]) => {
    const goal = goals.find(item => item.name === name)
    if (!goal || !isTableGoal(goal)) throw fail('invalid-request', `cases：团队目标里没有表格目标「${name}」（先用 nightshift_goal_save 建它）`)
    if (conditions && !applies(goal, conditions)) throw fail('invalid-request', `cases：团队目标「${name}」不适用于这个作业（适用条件：${goal.when.map(rule => `${rule.name} 为 ${rule.values.join(' 或 ')}`).join('，并且 ')}）`)
    return [name, parseRows(goal, raw, `cases.${name}`)]
  }))
}

/** What `fn` gives, or null when it throws. */
function attempt(fn) {
  try {
    return fn()
  } catch {
    return null
  }
}

/** A job's rows with `given` (goal → rows, empty to take a goal's away) laid over them. */
function withCases(cases, given) {
  const next = { ...cases }
  for (const [name, rows] of Object.entries(given)) {
    if (rows?.length) next[name] = rows
    else delete next[name]
  }
  return next
}

/** Which jobs a team goal applies to: rules `{ name: feature, values }`, a job needing one of the values for each; none is every job. */
const parseWhen = input => namedList(input ?? [], 'when', MAX_WHEN, (rule, field) => {
  const values = Array.isArray(rule?.values) ? [...new Set(rule.values.map((value, index) => text(value, `${field}.values[${index}]`, { max: 300 })))] : []
  if (values.length === 0 || values.length > MAX_VALUES) throw fail('invalid-request', `${field}.values：写这个特性的哪些取值适用（1 到 ${MAX_VALUES} 个），如 ["xxx 2机", "xxx 4机"]`)
  return { name: text(rule?.name, `${field}.name`, { max: 40 }), values }
})

/** A team goal's fields as saved: its definition (`readGoal`), how to test it, which jobs it applies to. */
const parseTeamGoal = input => ({
  ...readGoal(input),
  doc: text(input?.doc, 'doc', { max: 20_000, optional: true }),
  when: parseWhen(input?.when),
})

/** A feature's fields as saved; its name is the condition name it stands for, `when` the other features' values it is for. */
function parseFeature(input) {
  const name = text(input?.name, 'name', { max: 40 })
  const when = parseWhen(input?.when)
  if (when.some(rule => rule.name === name)) throw fail('invalid-request', `when：特性「${name}」的适用条件写的是别的特性（如 形态 为 分布式），不能是它自己`)
  return {
    name,
    note: text(input?.note, 'note', { max: 1_000, optional: true }),
    input: text(input?.input, 'input', { max: 1_000, optional: true }),
    when,
    inGroup: (input?.inGroup ?? input?.in_group) === true,
    blank: text(input?.blank ?? '', 'blank', { max: 100, optional: true }),
    valueWhen: parseValueWhen(input?.valueWhen ?? input?.value_when, name).filter(item => item.when.length),
    order: parseOrder(input?.order ?? input?.value_order),
  }
}

/** The values a feature's are sorted by, first to last (形态b, 形态a); the rest come after by name. */
function parseOrder(input) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input) || input.length > MAX_VALUES) throw fail('invalid-request', `value_order 必须是最多 ${MAX_VALUES} 个取值的数组，从先到后，如 ["形态b", "形态a"]`)
  const values = input.map((value, index) => text(value, `value_order[${index}]`, { max: 300 }))
  const twice = values.find((value, index) => values.indexOf(value) !== index)
  if (twice !== undefined) throw fail('invalid-request', `value_order：取值「${twice}」重复`)
  return values
}

/**
 * The values of a feature that go only with some conditions, `{ value, when }`,
 * `when` written as a goal's and naming other features (服务 = 订单服务 for
 * 机器 = xxx 特殊). An empty `when`, given to change them, takes a value's away.
 */
function parseValueWhen(input, name) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input) || input.length > MAX_VALUE_RULES) throw fail('invalid-request', `value_when 必须是最多 ${MAX_VALUE_RULES} 项的数组`)
  const seen = new Set()
  return input.map((item, index) => {
    const field = `value_when[${index}]`
    const value = text(item?.value, `${field}.value`, { max: 300 })
    if (seen.has(value)) throw fail('invalid-request', `${field}：取值「${value}」重复`)
    seen.add(value)
    const when = parseWhen(item?.when)
    if (when.some(rule => rule.name === name)) throw fail('invalid-request', `${field}：「${name} = ${value}」只用于哪些作业，写别的特性（如 服务 为 订单服务），不能是「${name}」自己`)
    return { value, when }
  })
}

/**
 * How conditions go against the features' rules: a feature with `when`
 * belongs to exactly the jobs it applies to (通信方式 to 形态 = 分布式), so
 * one it doesn't apply to can't have it and one it applies to must; one
 * without belongs to every job once some live job has it (`inUse`), unless
 * it says what a job without it is (`blank`); a value with a `when` (`valueWhen`) goes only with
 * what it names. With `known`, the names decided so far (combinations made
 * a name at a time), a rule waits until its names are. What is wrong, in
 * words; none when they fit. `unnamed: false` when `features` are only some
 * of them (the one being saved).
 */
function misfits(features, conditions, { inUse = null, known = null, unnamed: others = true } = {}) {
  const decided = names => !known || names.every(name => known.has(name))
  // A condition name no feature stands for yet holds as one with no rules: every job writes it once one does.
  const unnamed = !others ? [] : [...(inUse ?? [])].filter(name => !features.some(feature => feature.name === name)).map(name => ({ name }))
  return [...features, ...unnamed].flatMap(feature => {
    if (!decided([feature.name])) return []
    const wrong = []
    const own = conditions.find(item => item.name === feature.name)
    if (feature.when?.length) {
      if (decided(feature.when.map(rule => rule.name))) {
        const fits = applies(feature, conditions)
        if (own && !fits) wrong.push(`带了「${feature.name}」，可它只适用于${whenText(feature.when)}`)
        if (!own && fits && !feature.blank) wrong.push(`缺「${feature.name}」：${whenText(feature.when)}都要写它`)
      }
    } else if (!own && !feature.blank && inUse?.has(feature.name)) {
      wrong.push(`缺「${feature.name}」：别的作业写了它，每个作业都要写`)
    }
    if (own && feature.blank && own.value === feature.blank) wrong.push(`写了「${feature.name} = ${own.value}」：没写就是「${feature.blank}」，不用写`)
    const rule = own ? feature.valueWhen?.find(item => item.value === own.value) : null
    if (rule && decided(rule.when.map(item => item.name)) && !applies(rule, conditions)) wrong.push(`「${feature.name} = ${own.value}」只用于 ${whenShort(rule.when)}`)
    return wrong
  })
}

/** The condition names live jobs have, with `conditions` in place of the job `except` (the one being changed). */
const namesInUse = (jobs, conditions = [], except = null) => new Set([...jobs.filter(job => !job.archivedAt && job.id !== except).flatMap(job => job.conditions.map(item => item.name)), ...conditions.map(item => item.name)])

const MISFIT_HELP = '（规则见 nightshift_jobs 开头的特性；别的作业还没写某个特性时，和用户确认没写的是什么：有默认的（形态 没写就是 集中式，特性a 没写就是 关）用 nightshift_feature_save 的 blank 记下，那些作业不用动；没有默认的才用 fill_value 给它们补上值）'

function refuseMisfits(features, conditions, inUse) {
  const wrong = misfits(features, conditions, { inUse })
  if (wrong.length) throw fail('invalid-request', `「${jobLabel(conditions)}」和特性的规则对不上：${wrong.join('；')}${MISFIT_HELP}`)
}

/** The live jobs that break a feature's rules: id → what is wrong. */
function brokenJobs(jobs, features) {
  const inUse = namesInUse(jobs)
  return new Map(jobs.filter(job => !job.archivedAt).map(job => [job.id, misfits(features, job.conditions, { inUse })]).filter(([, wrong]) => wrong.length))
}

/** A change leaves no other live job breaking a rule it kept before (the first job with 形态 while the others have none). */
function refuseNewlyBroken(draft, before) {
  const fresh = [...brokenJobs(draft.jobs, draft.features)].filter(([id]) => !before.has(id))
  if (fresh.length) {
    throw fail('invalid-request', `这样改以后，作业${fresh.map(([id, wrong]) => `「${jobLabel(draft.jobs.find(job => job.id === id).conditions)}」（${id}，${wrong.join('；')}）`).join('')}就和特性的规则对不上了${MISFIT_HELP}`)
  }
}

/** A declined combination's fields as saved: some conditions, at least one, and why. */
function parseDeclined(input, field = 'declined') {
  const conditions = parseConditions(input?.conditions)
  if (conditions.length === 0) throw fail('invalid-request', `${field}.conditions：至少写一个条件，如 服务 = 商城前端、机器 = xxx 2机`)
  return { conditions, reason: text(input?.reason, `${field}.reason`, { max: 1_000 }) }
}

const declinedText = item => `${conditionText(item)}（${item.reason}）`

/** A job the team declined is no job to make: refused with the combination and how to take it back. */
function refuseDeclined(declined, conditions) {
  const covering = coveringOf(declined, conditions)
  if (covering) {
    throw fail('invalid-state', `「${jobLabel(conditions)}」是团队不要的组合 ${covering.id}：${declinedText(covering)}。用户确实要这个作业，先征得同意用 nightshift_job_decline 的 remove 撤销那一条（用户也可以在作业表下面的「不要的组合」里撤销），再建`)
  }
}

export function createLedger({ dir = '', logger, memoryOnly = false, keepAll = false }) {
  const jobsFile = path.join(dir, 'jobs.json')
  const featuresFile = path.join(dir, 'features.json')
  const declinedFile = path.join(dir, 'declined.json')
  const goalsFile = path.join(dir, 'goals.json')
  const runsDir = path.join(dir, 'runs')
  const indexFile = path.join(runsDir, 'index.json')
  let jobs = []
  let features = []
  let declined = []
  let goals = []
  let runs = []
  let queue = Promise.resolve()
  const listeners = new Set()

  /**
   * Load the files. The first time there is no index, the Sessions' own
   * history rows (the old layout) are imported under 其他, read from their
   * archived run files; state.json itself is left as it was. Rows from before
   * tasks had their own job are rebuilt from their run files.
   */
  async function load({ legacy = [], historyOnly = false } = {}) {
    if (historyOnly) {
      const index = await readJson(indexFile)
      if (index?.version === VERSION && Array.isArray(index.runs)) {
        runs = index.runs
        return
      }
      if (!index && !legacy.some(session => session.history?.length)) return
    }
    jobs = ((await readJson(jobsFile))?.jobs ?? []).map(upgrade)
    // 相邻对比 (`adjacent`) became 组内对比 (`inGroup`).
    features = ((await readJson(featuresFile))?.features ?? []).map(({ adjacent, optional, ...feature }) => ({ ...feature, inGroup: feature.inGroup ?? adjacent === true, valueWhen: feature.valueWhen ?? [], blank: feature.blank ?? (optional ? '没有' : ''), order: feature.order ?? [] }))
    // Jobs from before had their service turned into a condition: it is a feature like the others.
    if (jobs.some(job => job.conditions.some(item => item.name === SERVICE)) && !features.some(item => item.name === SERVICE)) {
      features.push({ name: SERVICE, note: '测的是代码里的哪个服务', input: '', changes: [{ at: Date.now(), note: '作业的服务改成了条件' }], createdAt: Date.now(), updatedAt: Date.now() })
    }
    goals = (await readJson(goalsFile))?.goals ?? []
    declined = (await readJson(declinedFile))?.declined ?? []
    spreadCases(goals, jobs)
    const index = await readJson(indexFile)
    if (index?.version === VERSION && Array.isArray(index.runs)) {
      runs = index.runs
      return
    }
    if ([1, 2].includes(index?.version) && Array.isArray(index.runs)) {
      runs = []
      for (const row of index.runs) runs.push(await upgradeRow(row))
      await writeAtomic(indexFile, `${JSON.stringify({ version: VERSION, runs })}\n`)
      logger?.info?.(`dsh-nightshift: 已把 ${runs.length} 条执行记录改为按任务归入作业`)
      return
    }
    const imported = []
    for (const record of legacy) {
      for (const item of record.history ?? []) {
        const run = await readJson(path.join(runsDir, `${item.runId}.json`)).catch(() => null)
        if (run?.id) imported.push(summarizeRun(run, record.sessionId))
      }
    }
    runs = imported.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
    await writeAtomic(indexFile, `${JSON.stringify({ version: VERSION, runs })}\n`)
    if (imported.length > 0) logger?.info?.(`dsh-nightshift: 已把 ${imported.length} 条旧历史并入全局记录（归入「其他」）`)
  }

  /**
   * A row from when the whole run was filed under one job: every task gets
   * that job. Rebuilt from the run file when it is there (each task's own
   * goals); a run filed under a job afterwards gets the job in its file too.
   */
  async function upgradeRow(row) {
    const file = path.join(runsDir, `${row.runId}.json`)
    const run = upgradeRun(await readJson(file).catch(() => null))
    if (run?.id) {
      const job = row.jobId ? shown(row.jobId) : null
      if (job && run.plan.tasks.every(task => !task.job)) {
        for (const task of run.plan.tasks) task.job = { ...jobSnapshot(job), version: row.jobVersion ?? job.version }
        await writeAtomic(file, `${JSON.stringify(run)}\n`).catch(cause => logger?.warn?.(`dsh-nightshift: 更新执行记录 ${row.runId} 失败：${cause?.message ?? cause}`))
      }
      // Rows from then had a job's tasks in a run as one execution.
      const { taskExecutions: _each, ...summary } = summarizeRun(run, row.sessionId ?? null)
      return summary
    }
    const { jobId = null, jobVersion = null, goals = {}, revision = null, ...rest } = row
    const filedOn = rest.tasks.find(task => task.status === 'accepted') ?? rest.tasks[0]
    return {
      ...rest,
      tasks: rest.tasks.map(task => ({ ...task, jobId, jobVersion, goals: task === filedOn ? goals : {}, revision: task === filedOn ? revision : null })),
    }
  }

  function emit() {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch (cause) {
        logger?.warn?.(`dsh-nightshift: 全局记录监听器失败：${cause?.message ?? cause}`)
      }
    }
  }

  /** Serialize a change to jobs, goals and runs, keep each job's latest runs, persist, notify. */
  function mutate(fn) {
    const operation = queue.then(async () => {
      const draft = { jobs: structuredClone(jobs), features: structuredClone(features), declined: structuredClone(declined), goals: structuredClone(goals), runs: structuredClone(runs) }
      const result = await fn(draft)
      // A run goes once none of its jobs (or 其他) still counts it among their latest.
      const kept = new Map()
      const dropped = []
      for (let index = draft.runs.length - 1; !keepAll && index >= 0; index -= 1) {
        let wanted = false
        for (const key of rowKeys(draft.runs[index])) {
          const count = (kept.get(key) ?? 0) + 1
          kept.set(key, count)
          if (count <= MAX_PER_JOB) wanted = true
        }
        if (!wanted) dropped.push(draft.runs[index].runId)
      }
      if (dropped.length > 0) draft.runs = draft.runs.filter(row => !dropped.includes(row.runId))
      await writeAtomic(jobsFile, `${JSON.stringify({ version: VERSION, jobs: draft.jobs })}\n`)
      await writeAtomic(featuresFile, `${JSON.stringify({ version: 1, features: draft.features })}\n`)
      await writeAtomic(goalsFile, `${JSON.stringify({ version: 1, goals: draft.goals })}\n`)
      await writeAtomic(declinedFile, `${JSON.stringify({ version: 1, declined: draft.declined })}\n`)
      await writeAtomic(indexFile, `${JSON.stringify({ version: VERSION, runs: draft.runs })}\n`)
      jobs = draft.jobs
      features = draft.features
      declined = draft.declined
      goals = draft.goals
      runs = draft.runs
      dropped.forEach(runId => void rm(path.join(runsDir, `${runId}.json`), { force: true }).catch(() => undefined))
      emit()
      return result
    })
    queue = operation.catch(() => undefined)
    return operation
  }

  const byId = id => jobs.find(item => item.id === id) ?? null
  /** A job by its id as everyone reads it (`present`), or null. */
  const shown = id => {
    const job = byId(id)
    return job ? present(job, jobs, goals) : null
  }

  /** Conditions as written in a reference: 服务 = 订单服务，机器 = xxx 2机 (，,；; or new lines between). */
  const conditionsIn = value => (value.includes('=')
    ? value.split(/[，,；;\n]+/).map(part => part.split('=').map(item => item.trim())).filter(parts => parts.length === 2 && parts[0] && parts[1]).map(([name, conditionValue]) => ({ name, value: conditionValue }))
    : null)

  /**
   * A live job by its id, by its conditions (written out, or as its name
   * 订单服务 · xxx 2机 · main), or by the name it had before (while it still
   * shows it) when only one job had it. Unknown, archived and ambiguous
   * references are refused with what there is. `list` is presented jobs.
   */
  function find(list, ref) {
    const value = String(ref ?? '').trim()
    const live = list.filter(item => !item.archivedAt)
    const byKey = live.find(item => item.id === value)
    if (byKey) return byKey
    const written = conditionsIn(value)
    const matched = live.filter(item => item.name === value || (written && conditionKey(written) === conditionKey(item.conditions)))
    const named = matched.length ? matched : live.filter(item => item.old?.name === value)
    if (named.length === 1) return named[0]
    if (named.length > 1) {
      throw fail('ambiguous-job', `有 ${named.length} 个作业对得上「${value}」，用 id 指定：${named.map(item => `${item.id}（${conditionText(item)}${item.old ? `，原名「${item.old.name}」` : ''}）`).join('；')}`)
    }
    const archived = list.find(item => item.archivedAt && (item.id === value || item.name === value || (written && conditionKey(written) === conditionKey(item.conditions))))
    if (archived) {
      throw fail('unknown-job', archived.merged
        ? `作业 ${archived.id} 已并入别的作业，用条件相同的那个`
        : `作业「${archived.name}」（${archived.id}）已归档，不再测；要测它先取消归档（征得用户同意后用 nightshift_job_archive 的 unarchive，或用户在作业表里点）`)
    }
    const names = live.map(item => `「${item.name}」（${item.id}）`).join('')
    throw fail('unknown-job', `没有作业「${value}」：用作业 id，或照抄它的条件（如「${SERVICE} = 订单服务，机器 = xxx 2机」）。${names ? `现有作业：${names}` : '还没有任何作业'}（用 nightshift_jobs 查看）`)
  }

  /**
   * An archived job (merged ones aside) by its id or its conditions, as `find`
   * does for the live; refused with the archived there are.
   */
  function findArchived(list, ref) {
    const value = String(ref ?? '').trim()
    const archived = list.filter(item => item.archivedAt && !item.merged)
    const written = conditionsIn(value)
    const same = item => item.id === value || item.name === value || (written && conditionKey(written) === conditionKey(item.conditions))
    const job = archived.find(same)
    if (job) return job
    if (list.some(item => !item.archivedAt && same(item))) throw fail('invalid-request', `作业「${value}」没有归档`)
    throw fail('unknown-job', `没有已归档的作业「${value}」。${archived.length ? `已归档的：${archived.map(item => `「${item.name}」（${item.id}）`).join('')}` : '现在没有已归档的作业'}`)
  }

  /**
   * The jobs (live, or `archived`) a match picks: rules `{ name, values }`
   * as a goal's `when`, a job's value of a feature being what it writes, else
   * the feature's default (形态 not written is 集中式).
   */
  function matching(rules, { archived = false } = {}) {
    const given = parseWhen(rules)
    if (given.length === 0) throw fail('invalid-request', 'match 至少写一条，如 [{ "name": "分支", "values": ["dev"] }]')
    const valueOf = (job, name) => job.conditions.find(item => item.name === name)?.value ?? blanksOf(features, job.conditions).find(item => item.name === name)?.blank
    return jobs.filter(job => Boolean(job.archivedAt) === archived && !isMerged(job))
      .filter(job => given.every(rule => rule.values.includes(valueOf(job, rule.name))))
      .map(job => present(job, jobs, goals))
  }

  /**
   * A job is its conditions: no two live jobs may share them, and a job made
   * or changed doesn't take an archived one's (it is taken back instead);
   * one taken back minds only the live (`archived` false).
   */
  function checkUnique(list, job, { archived = true } = {}) {
    const same = item => item.id !== job.id && conditionKey(item.conditions) === conditionKey(job.conditions)
    const twin = list.find(item => !item.archivedAt && same(item))
    if (twin) throw fail('invalid-state', `已经有一个条件相同的作业 ${twin.id}（${conditionText(twin)}）：条件就是作业，同样的条件只能有一个作业。要改它就用 job 指定它；两个都在时用 nightshift_job_merge 合成一个`)
    const kept = archived ? list.find(item => item.archivedAt && !isMerged(item) && same(item)) : null
    if (kept) throw fail('invalid-state', `条件相同的作业 ${kept.id}（${conditionText(kept)}）已归档：同样的条件只能有一个作业，要测它就取消归档（征得用户同意后用 nightshift_job_archive 的 unarchive）`)
  }

  /** A job's definition changes: the version it replaces is kept, the change logged. */
  async function revise(job, fields, note, now) {
    await writeAtomic(path.join(dir, 'jobs', job.id, `${job.version}.json`), `${JSON.stringify(job)}\n`)
    Object.assign(job, fields, { version: job.version + 1, updatedAt: now })
    job.changes = [...job.changes, { at: now, version: job.version, note }].slice(-MAX_CHANGES)
  }

  // Only the team server calls this with snapshots from its own audit trail.
  // A feature or goal and all the jobs it rewrote must move together. Never
  // rewind a job version, or implicitly clear rows that appeared afterwards.
  function restoreDefinitions(entries, note) {
    return mutate(async draft => {
      const before = brokenJobs(draft.jobs, draft.features)
      const now = Date.now()
      const revised = []
      for (const { kind, key, value, position } of entries) {
        if (kind === 'jobs') {
          const job = draft.jobs.find(item => item.id === key)
          if (!job || !value) throw fail('invalid-state', '新建的作业请用归档保留历史')
          const fields = { conditions: value.conditions, doc: value.doc, cases: value.cases }
          revised.push({ job, fields, moved: conditionKey(job.conditions) !== conditionKey(fields.conditions) })
          continue
        }
        const list = draft[kind]
        const index = list.findIndex(item => item.name === key)
        const current = list[index]
        if (!value) {
          if (current) list.splice(index, 1)
          continue
        }
        const item = { ...value, createdAt: current?.createdAt ?? now, updatedAt: now,
          changes: [...(current?.changes ?? []), { at: now, note }].slice(-MAX_CHANGES) }
        if (current) list[index] = item
        else list.splice(position, 0, item)
      }
      if (draft.features.length > MAX_FEATURES || draft.goals.length > MAX_TEAM_GOALS) throw fail('invalid-state', '恢复将超过团队特性或目标数量上限')
      for (const { job, fields } of revised) await revise(job, fields, note, now)
      for (const { job, moved } of revised) if (moved && !job.archivedAt) {
        checkUnique(draft.jobs, job)
        refuseDeclined(draft.declined, job.conditions)
        refuseMisfits(draft.features, job.conditions, namesInUse(draft.jobs))
      }
      const goal = entries.find(item => item.kind === 'goals')
      if (goal) for (const job of draft.jobs) {
        const rows = job.cases[goal.key]
        if (rows?.length) parseJobCases({ [goal.key]: rows }, draft.goals)
      }
      for (const { job } of revised) parseJobCases(job.cases, draft.goals)
      refuseNewlyBroken(draft, before)
      refuseDegradation(draft.goals, draft.features)
    })
  }

  /**
   * Create a job (no `job`) or update the named one: its conditions, its
   * document, its rows of table goals (`cases`, by goal: a goal given gets
   * these rows, the others keep theirs). Given fields replace the old ones
   * whole; every save records its `note` and bumps the version.
   */
  function saveJob(input) {
    const note = text(input?.note, 'note', { max: 1_000 })
    return mutate(async draft => {
      const now = Date.now()
      const fields = {}
      if (input.conditions !== undefined) fields.conditions = parseConditions(input.conditions)
      if (input.doc !== undefined) fields.doc = text(input.doc, 'doc', { max: 50_000, optional: true })
      const ref = input.job === undefined || input.job === null || input.job === '' ? null : find(draft.jobs.map(job => present(job, draft.jobs, draft.goals)), input.job)
      const current = ref ? draft.jobs.find(item => item.id === ref.id) : null
      if (input.cases !== undefined) fields.cases = withCases(current?.cases ?? {}, parseJobCases(input.cases, draft.goals, fields.conditions ?? current?.conditions ?? []))
      const before = brokenJobs(draft.jobs, draft.features)
      if (current) {
        if (Object.keys(fields).length === 0) throw fail('invalid-request', '更新作业至少需要 conditions、doc、cases 之一')
        checkUnique(draft.jobs, { ...current, ...fields })
        if (fields.conditions) {
          refuseMisfits(draft.features, fields.conditions, namesInUse(draft.jobs, fields.conditions, current.id))
          refuseDeclined(draft.declined, fields.conditions)
        }
        await revise(current, fields, note, now)
        refuseNewlyBroken(draft, before)
        return { ...present(current, draft.jobs, draft.goals), created: false }
      }
      if (!fields.conditions?.length) throw fail('invalid-request', `新建作业要写 conditions：作业就是它的条件，如 ${SERVICE} = 订单服务、机器 = xxx 2机、分支 = main`)
      if (draft.jobs.length >= MAX_JOBS) throw fail('invalid-state', `作业最多 ${MAX_JOBS} 个`)
      const created = {
        id: `job-${randomBytes(4).toString('hex')}`,
        conditions: fields.conditions,
        doc: fields.doc ?? '',
        cases: fields.cases ?? {},
        version: 1,
        changes: [{ at: now, version: 1, note }],
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        old: null,
      }
      checkUnique(draft.jobs, created)
      refuseMisfits(draft.features, created.conditions, namesInUse(draft.jobs, created.conditions))
      refuseDeclined(draft.declined, created.conditions)
      draft.jobs.push(created)
      refuseNewlyBroken(draft, before)
      return { ...present(created, draft.jobs, draft.goals), created: true }
    })
  }

  /**
   * Create, change or delete the team goal of that name. Given definition
   * fields replace the old ones (a table's whole shape is read again);
   * `delete` takes it off every job, its results staying in the history.
   * `job_cases` (job → rows) sets jobs' own rows of a table goal in the same
   * save. Jobs' rows follow the goal: read again against a changed shape (a
   * live job's that no longer fit are refused unless `job_cases` gives new
   * ones), gone with the goal or when it is no table. Returns the goal, the
   * live jobs that now have it, gained it, lost it, and whose rows changed.
   */
  function saveGoal(input) {
    const reason = text(input?.reason, 'reason', { max: 1_000 })
    return mutate(async draft => {
      const now = Date.now()
      const name = text(input?.name, 'name', { max: 80 })
      const at = draft.goals.findIndex(item => item.name === name)
      const current = at === -1 ? null : draft.goals[at]
      const live = draft.jobs.filter(job => !job.archivedAt)
      const had = new Set(current ? live.filter(job => applies(current, job.conditions)).map(job => job.id) : [])
      const named = ids => live.filter(job => ids.has(job.id)).map(job => present(job, draft.jobs, draft.goals))
      const change = `团队目标「${name}」：${reason}`
      if (input?.delete === true) {
        if (!current) throw fail('invalid-request', `没有团队目标「${name}」`)
        if (input.job_cases !== undefined) throw fail('invalid-request', '删除目标时不能给 job_cases')
        draft.goals.splice(at, 1)
        for (const job of draft.jobs) if (job.cases[name]) await revise(job, { cases: withCases(job.cases, { [name]: [] }) }, change, now)
        return { goal: structuredClone(current), deleted: true, users: [], gained: [], lost: named(had), relisted: [] }
      }
      const given = Object.fromEntries(['note', 'doc', 'kind', 'keys', 'metrics', 'open', 'when', 'degradation'].filter(field => input[field] !== undefined).map(field => [field, input[field]]))
      // A 劣化 given in part (only the threshold) changes those fields of the one there; {} takes it away.
      if (given.degradation && Object.keys(given.degradation).length && current?.degradation) given.degradation = { ...current.degradation, ...given.degradation }
      if (!current && draft.goals.length >= MAX_TEAM_GOALS) throw fail('invalid-state', `团队目标最多 ${MAX_TEAM_GOALS} 个`)
      const goal = { ...parseTeamGoal({ ...current, ...given, name }), changes: [...(current?.changes ?? []), { at: now, note: reason }].slice(-MAX_CHANGES), createdAt: current?.createdAt ?? now, updatedAt: now }
      refuseDegradation([goal], draft.features)
      // A base newly written names a value some job has (or the feature's default), so a slip isn't kept.
      for (const item of given.degradation && goal.degradation ? goal.degradation.base : []) {
        const feature = draft.features.find(entry => entry.name === item.name)
        if (feature.blank !== item.value && !live.some(job => job.conditions.some(entry => entry.name === item.name && entry.value === item.value))) {
          throw fail('invalid-request', `degradation.base：没有作业的「${item.name}」是「${item.value}」${feature.blank ? `（没写就是「${feature.blank}」）` : ''}；照作业里的写法写`)
        }
      }
      // Each job's rows as they will be: given, read again against the goal's shape, or gone.
      const listed = new Map()
      if (input?.job_cases !== undefined) {
        if (input.job_cases === null || typeof input.job_cases !== 'object' || Array.isArray(input.job_cases)) throw fail('invalid-request', 'job_cases 是一个对象：{ "作业 id": [行, …] }')
        if (!isTableGoal(goal)) throw fail('invalid-request', 'job_cases 只用于表格目标')
        const presented = live.map(job => present(job, draft.jobs, draft.goals))
        for (const [ref, raw] of Object.entries(input.job_cases)) {
          const job = find(presented, ref)
          if (!applies(goal, job.conditions)) throw fail('invalid-request', `job_cases：作业「${job.name}」（${job.id}）不在这个目标的适用条件里`)
          listed.set(job.id, parseRows(goal, raw, `job_cases.${ref}`))
        }
      }
      const unfit = []
      const relisted = []
      for (const job of draft.jobs) {
        const before = job.cases[name] ?? []
        let after = before
        if (listed.has(job.id)) after = listed.get(job.id)
        else if (before.length && !isTableGoal(goal)) after = []
        else if (before.length) {
          try {
            after = parseRows(goal, before, 'cases')
          } catch {
            if (!job.archivedAt) unfit.push(job)
            after = []
          }
        }
        if (JSON.stringify(after) !== JSON.stringify(before)) relisted.push([job, after])
      }
      if (unfit.length) throw fail('invalid-request', `作业${unfit.map(job => `「${jobLabel(job.conditions)}」（${job.id}）`).join('')}自己列的「${name}」的行和新的 key 列对不上：在 job_cases 里一起给出它们的新行（不要了就写 []）`)
      if (current) draft.goals[at] = goal
      else draft.goals.push(goal)
      for (const [job, rows] of relisted) await revise(job, { cases: withCases(job.cases, { [name]: rows }) }, change, now)
      const has = new Set(live.filter(job => applies(goal, job.conditions)).map(job => job.id))
      return {
        goal: structuredClone(goal),
        created: !current,
        users: named(has),
        gained: named(new Set([...has].filter(id => !had.has(id)))),
        lost: named(new Set([...had].filter(id => !has.has(id)))),
        relisted: named(new Set(relisted.map(([job]) => job.id))),
      }
    })
  }

  /**
   * Merge a job into another with the same work: every execution filed under
   * `fromId` is filed under `intoId` (its run file's task too), then `fromId`
   * is archived, merged (`isMerged`): kept, never shown.
   */
  function merge(fromId, intoId, note) {
    return mutate(async draft => {
      const from = draft.jobs.find(item => item.id === fromId && !item.archivedAt)
      const into = draft.jobs.find(item => item.id === intoId && !item.archivedAt)
      if (!from || !into) throw fail('unknown-job', `没有作业 ${from ? intoId : fromId}`)
      if (from.id === into.id) throw fail('invalid-request', '不能把作业并入它自己')
      const snapshot = jobSnapshot(present(into, draft.jobs, draft.goals))
      let moved = 0
      for (const row of draft.runs) {
        const tasks = row.tasks.filter(task => task.jobId === from.id)
        if (tasks.length === 0) continue
        if (row.tasks.some(task => task.jobId === into.id)) settlePerTask(row)
        for (const task of tasks) Object.assign(task, { jobId: into.id, jobVersion: into.version })
        moved += tasks.length
        const file = path.join(runsDir, `${row.runId}.json`)
        const run = upgradeRun(await readJson(file).catch(() => null))
        const definitions = run?.plan?.tasks.filter(item => tasks.some(task => task.id === item.id)) ?? []
        if (definitions.length === 0) continue
        for (const definition of definitions) definition.job = { ...snapshot, inputs: definition.job?.inputs ?? [] }
        await writeAtomic(file, `${JSON.stringify(run)}\n`)
      }
      // Old goals no team goal has taken over yet go along, so the work keeps them.
      const carried = (from.old?.goals ?? []).filter(goal => !(into.old?.goals ?? []).some(item => item.name === goal.name))
      if (carried.length) into.old = { name: into.old?.name ?? from.old.name, goals: [...(into.old?.goals ?? []), ...carried] }
      const now = Date.now()
      // So do the rows it listed: the job kept has its own, then the merged one's it lacks.
      const cases = { ...into.cases }
      for (const [name, rows] of Object.entries(from.cases)) {
        const goal = draft.goals.find(item => item.name === name)
        if (!goal || !isTableGoal(goal)) continue
        const have = cases[name] ?? []
        const extra = rows.filter(row => !have.some(item => rowId(goal, item) === rowId(goal, row)))
        if (extra.length) cases[name] = [...have, ...extra]
      }
      if (JSON.stringify(cases) !== JSON.stringify(into.cases)) await revise(into, { cases }, `并入 ${from.id} 时加上它列的行`, now)
      from.archivedAt = now
      from.changes = [...from.changes, { at: now, version: from.version, note: `并入 ${jobLabel(into.conditions)}（${into.id}）${note ? `：${note}` : ''}` }].slice(-MAX_CHANGES)
      into.changes = [...into.changes, { at: now, version: into.version, note: `并入了 ${from.id}${from.old ? `（原名「${from.old.name}」）` : ''}的 ${moved} 次执行${note ? `：${note}` : ''}` }].slice(-MAX_CHANGES)
      return { from: present(from, draft.jobs, draft.goals), into: present(into, draft.jobs, draft.goals), moved }
    })
  }

  /**
   * Archive jobs (`archived` true) or take them back, all or none. Their
   * definitions and history stay; an archived job is out of the Routers'
   * reach. One taken back keeps the rules a live job keeps. Those already so
   * are left; a merged one can't be taken back.
   */
  function setArchived(ids, archived, note) {
    return mutate(draft => {
      const now = Date.now()
      const before = brokenJobs(draft.jobs, draft.features)
      const changed = []
      for (const id of new Set(ids)) {
        const job = draft.jobs.find(item => item.id === id)
        if (!job) throw fail('unknown-job', `没有作业 ${id}`)
        if (Boolean(job.archivedAt) === archived) continue
        if (!archived) {
          if (isMerged(job)) throw fail('invalid-state', `作业 ${job.id} 已并入别的作业，不能取消归档`)
          checkUnique(draft.jobs, job, { archived: false })
          refuseMisfits(draft.features, job.conditions, namesInUse(draft.jobs, job.conditions))
          refuseDeclined(draft.declined, job.conditions)
        }
        job.archivedAt = archived ? now : null
        job.changes = [...job.changes, { at: now, version: job.version, note: archived ? `归档${note ? `：${note}` : ''}` : '取消归档' }].slice(-MAX_CHANGES)
        changed.push(job)
      }
      if (!archived) refuseNewlyBroken(draft, before)
      return changed.map(job => present(job, draft.jobs, draft.goals))
    })
  }

  /**
   * Create or update the feature of that name (given fields replace the old
   * ones), or delete it. Jobs follow by name: what they are asked at each
   * execution changes with it, their definitions don't. Returns the feature
   * and the live jobs that have a condition of its name.
   */
  function saveFeature(input) {
    const reason = text(input?.reason, 'reason', { max: 1_000 })
    const fill = input?.fill_value === undefined || input?.fill_value === null || input?.fill_value === '' ? null : text(input.fill_value, 'fill_value', { max: 300 })
    return mutate(async draft => {
      const now = Date.now()
      const before = brokenJobs(draft.jobs, draft.features)
      const name = text(input?.name, 'name', { max: 40 })
      const users = draft.jobs.filter(job => !job.archivedAt && job.conditions.some(item => item.name === name)).map(job => present(job, draft.jobs, draft.goals))
      const at = draft.features.findIndex(item => item.name === name)
      if (input?.delete === true) {
        if (at === -1) throw fail('invalid-request', `没有特性「${name}」`)
        const [gone] = draft.features.splice(at, 1)
        refuseDegradation(draft.goals, draft.features)
        return { feature: gone, deleted: true, users }
      }
      let feature = draft.features[at] ?? null
      if (!feature) {
        if (draft.features.length >= MAX_FEATURES) throw fail('invalid-state', `特性最多 ${MAX_FEATURES} 个`)
        feature = { ...parseFeature(input), changes: [{ at: now, note: reason }], createdAt: now, updatedAt: now }
        draft.features.push(feature)
      } else {
        // Values given replace those values' rules, an empty when taking one away; the others stay.
        const given = parseValueWhen(input.value_when, name)
        const valueWhen = [...(feature.valueWhen ?? []).filter(item => !given.some(entry => entry.value === item.value)), ...given]
        Object.assign(feature, parseFeature({ name, note: input.note ?? feature.note, input: input.input ?? feature.input, when: input.when ?? feature.when, inGroup: input.in_group ?? feature.inGroup, blank: input.blank ?? feature.blank, valueWhen, order: input.value_order ?? feature.order }), {
          updatedAt: now,
          changes: [...(feature.changes ?? []), { at: now, note: reason }].slice(-MAX_CHANGES),
        })
      }
      // The live jobs without it that are to have it take the value given, each a new version of the job.
      // The jobs writing what not writing now says lose that condition: one meaning, one way.
      const cleared = []
      if (feature.blank) {
        if (fill === feature.blank) throw fail('invalid-request', `fill_value：没写「${name}」就是「${fill}」，不用补`)
        const writing = draft.jobs.filter(job => !job.archivedAt && job.conditions.some(item => item.name === name && item.value === feature.blank))
        const next = new Map(writing.map(job => [job.id, job.conditions.filter(item => item.name !== name)]))
        const clashes = [...next].flatMap(([id, conditions]) => draft.jobs.filter(other => !other.archivedAt && other.id !== id && conditionKey(next.get(other.id) ?? other.conditions) === conditionKey(conditions)).map(other => [id, other]))
        if (clashes.length) {
          throw fail('invalid-state', `没写「${name}」就是「${feature.blank}」，写了的要去掉，去掉以后有作业条件相同：${clashes.map(([id, other]) => `「${jobLabel(draft.jobs.find(job => job.id === id).conditions)}」（${id}）和「${jobLabel(other.conditions)}」（${other.id}）`).join('；')}。同一个作业先用 nightshift_job_merge 合成一个（执行历史并过去），再存`)
        }
        for (const job of writing) {
          await revise(job, { conditions: next.get(job.id) }, `特性「${name}」没写就是「${feature.blank}」：去掉写着的 ${feature.blank}（${reason}）`, now)
          cleared.push(present(job, draft.jobs, draft.goals))
        }
      }
      const filled = []
      if (fill !== null) {
        const lacking = draft.jobs.filter(job => !job.archivedAt && !job.conditions.some(item => item.name === name) && (!feature.when?.length || applies(feature, job.conditions)))
        const next = new Map(lacking.map(job => [job.id, [...job.conditions, { name, value: fill }]]))
        const clashes = [...next].flatMap(([id, conditions]) => draft.jobs.filter(other => !other.archivedAt && other.id !== id && conditionKey(next.get(other.id) ?? other.conditions) === conditionKey(conditions)).map(other => [id, other]))
        if (clashes.length) {
          throw fail('invalid-state', `补上「${name} = ${fill}」以后有作业条件相同：${clashes.map(([id, other]) => `「${jobLabel(draft.jobs.find(job => job.id === id).conditions)}」（${id}）和「${jobLabel(other.conditions)}」（${other.id}）`).join('；')}。同一个作业先用 nightshift_job_merge 合成一个（执行历史并过去），再补`)
        }
        for (const job of lacking) {
          refuseDeclined(draft.declined, next.get(job.id))
          await revise(job, { conditions: next.get(job.id) }, `特性「${name}」：没写的补上 ${fill}（${reason}）`, now)
          filled.push(present(job, draft.jobs, draft.goals))
        }
      }
      // Its rules hold for every live job: the ones they don't are changed first.
      const inUse = namesInUse(draft.jobs)
      const unfit = draft.jobs.filter(job => !job.archivedAt).map(job => [job, misfits([feature], job.conditions, { inUse, unnamed: false })]).filter(([, wrong]) => wrong.length)
      if (unfit.length) {
        throw fail('invalid-request', `作业${unfit.map(([job, wrong]) => `「${jobLabel(job.conditions)}」（${job.id}，${wrong.join('；')}）`).join('')}和「${name}」的规则对不上：先和用户商定：都缺这个条件的，有默认的（没写就是 集中式、关）用 blank 记下，那些作业不用动，没有默认的才用 fill_value 一次补上；别的用 nightshift_job_save 改好这些作业的条件（该有的加上、不该有的去掉；改完条件相同的用 nightshift_job_merge 合并），再存。改已有的适用条件时，先存 when: [] 和 blank（没写时是什么）放开（取值的写 value_when 里那个取值的 when: []），改好作业再写新的（不该空着的，blank 写空字符串收回）`)
      }
      refuseNewlyBroken(draft, before)
      refuseDegradation(draft.goals, draft.features)
      return { feature: structuredClone(feature), created: at === -1, users, filled, cleared }
    })
  }

  /**
   * Change the declined combinations: `remove` takes those ids back, `add`
   * records combinations ({ conditions, reason }; the same conditions again
   * only change the reason). A combination covering a live job is refused:
   * that job is deleted first. Returns what was added, changed and removed.
   */
  function decline({ add = [], remove = [] } = {}) {
    if (!Array.isArray(add) || !Array.isArray(remove) || add.length + remove.length === 0) throw fail('invalid-request', '给 add（要记下的不要的组合）或 remove（要撤销的 id）')
    return mutate(draft => {
      const now = Date.now()
      const result = { added: [], changed: [], removed: [] }
      for (const ref of remove.map(item => String(item ?? '').trim())) {
        const at = draft.declined.findIndex(item => item.id === ref)
        if (at === -1) throw fail('invalid-request', `没有不要的组合 ${ref}${draft.declined.length ? `；现有：${draft.declined.map(item => `${item.id}（${conditionText(item)}）`).join('、')}` : ''}`)
        result.removed.push(...draft.declined.splice(at, 1))
      }
      const live = draft.jobs.filter(job => !job.archivedAt)
      const known = new Set([...draft.features.map(feature => feature.name), ...live.flatMap(job => job.conditions.map(item => item.name))])
      for (const [index, raw] of add.entries()) {
        const fields = parseDeclined(raw, `add[${index}]`)
        const unknown = fields.conditions.find(item => !known.has(item.name))
        if (unknown) throw fail('invalid-request', `add[${index}]：没有特性「${unknown.name}」，条件的名称照 nightshift_jobs 里的写`)
        const jobs = live.filter(job => covers(fields, job.conditions))
        if (jobs.length) throw fail('invalid-state', `add[${index}]：作业${jobs.map(job => `「${jobLabel(job.conditions)}」（${job.id}）`).join('')}就在这个组合里：不要${jobs.length > 1 ? '它们' : '它'}就先征得同意用 nightshift_job_archive 归档，再记下`)
        const same = draft.declined.find(item => conditionKey(item.conditions) === conditionKey(fields.conditions))
        if (same) {
          Object.assign(same, { reason: fields.reason, updatedAt: now })
          result.changed.push(structuredClone(same))
          continue
        }
        if (draft.declined.length >= MAX_DECLINED) throw fail('invalid-state', `不要的组合最多 ${MAX_DECLINED} 条：把几条概括成一条（少写几个条件）`)
        const created = { id: `declined-${randomBytes(4).toString('hex')}`, ...fields, createdAt: now, updatedAt: now }
        draft.declined.push(created)
        result.added.push(structuredClone(created))
      }
      return result
    })
  }

  /**
   * Make jobs of combinations without one (`gaps`): those given, or every one
   * listed (`all`). Each takes the rows its nearest job lists of the table
   * goals that apply to it, its document empty. One given that is no gap (it
   * has a job, archived too, is declined or doesn't fit) is refused, and so
   * is all of it while some live job breaks a rule (an old job without 形态
   * would be made again with it). Returns the jobs made.
   */
  function fill({ combinations = [], all = false, note }) {
    const why = text(note, 'note', { max: 1_000 })
    if (!all && (!Array.isArray(combinations) || combinations.length === 0)) throw fail('invalid-request', '给 combinations（要补的组合，每个是一组条件），或 all: true 补上 nightshift_job_gaps 列出的全部')
    return mutate(draft => {
      const now = Date.now()
      const broken = brokenJobs(draft.jobs, draft.features)
      if (broken.size) throw fail('invalid-state', `还有 ${broken.size} 个作业的条件没写全（${[...broken.keys()].map(id => jobLabel(draft.jobs.find(job => job.id === id).conditions)).join('、')}），这时的组合不准：先和用户补齐（nightshift_jobs 最后列着），再补充作业`)
      const { gaps } = gapsOf(draft.jobs, draft.declined, draft.features)
      const chosen = all ? gaps : combinations.map((raw, index) => {
        const conditions = namedList(raw, `combinations[${index}]`, MAX_CONDITIONS, (item, field) => ({ name: text(item?.name, `${field}.name`, { max: 40 }), value: text(item?.value, `${field}.value`, { max: 300 }) }))
        const gap = gaps.find(item => conditionKey(item.conditions) === conditionKey(conditions))
        if (!gap) throw fail('invalid-request', `combinations[${index}]：「${jobLabel(conditions)}」不是还没有作业的组合（已经有作业（包括已归档的）、是不要的组合，或和适用条件对不上；照 nightshift_job_gaps 列的写）`)
        return gap
      })
      const made = []
      for (const gap of chosen) {
        if (draft.jobs.length >= MAX_JOBS) throw fail('invalid-state', `作业最多 ${MAX_JOBS} 个`)
        const nearest = draft.jobs.find(job => job.id === gap.nearest)
        const cases = Object.fromEntries(Object.entries(nearest?.cases ?? {}).filter(([name]) => {
          const goal = draft.goals.find(item => item.name === name)
          return isTableGoal(goal) && applies(goal, gap.conditions)
        }))
        const created = { id: `job-${randomBytes(4).toString('hex')}`, conditions: gap.conditions, doc: '', cases, version: 1, changes: [{ at: now, version: 1, note: why }], createdAt: now, updatedAt: now, archivedAt: null, old: null }
        draft.jobs.push(created)
        made.push({ ...present(created, draft.jobs, draft.goals), from: nearest?.id ?? null })
      }
      return { made }
    })
  }

  /** A kept earlier version of a job's definition. */
  async function jobVersion(id, version) {
    const current = byId(id)
    if (current && current.version === Number(version)) return present(current, jobs, goals)
    const kept = await readJson(path.join(dir, 'jobs', id, `${Number(version)}.json`))
    if (!kept) throw fail('unknown-job', `作业没有保留 v${version} 的定义`)
    return present(upgrade(kept), jobs, goals)
  }

  /**
   * File earlier work under a job: each reference is `runId` (its one task
   * without a job) or `runId/taskId`. The run file's task gets the job too.
   */
  function attach(jobId, refs, imports = []) {
    return mutate(async draft => {
      // Include previously private runs in the same mutation as their first filing.
      const files = new Map()
      for (const { row, run } of imports) {
        if (draft.runs.some(item => item.runId === row.runId)) throw fail('invalid-state', '执行记录已存在，请刷新后重试')
        draft.runs.push(row)
        files.set(row.runId, run)
      }
      if (imports.length) draft.runs.sort((a, b) => a.endedAt - b.endedAt)
      const job = draft.jobs.find(item => item.id === jobId)
      if (!job) throw fail('unknown-job', `没有作业 ${jobId}`)
      const moved = []
      for (const ref of refs) {
        const [runId, taskId] = String(ref).split('/')
        const row = draft.runs.find(item => item.runId === runId)
        if (!row) throw fail('unknown-run', `没有执行记录 ${runId}`)
        let task
        if (taskId) {
          task = row.tasks.find(item => item.id === taskId)
          if (!task) throw fail('unknown-task', `执行 ${runId} 里没有任务 ${taskId}`)
        } else {
          const loose = row.tasks.filter(item => !item.jobId)
          if (loose.length !== 1) throw fail('invalid-request', `执行 ${runId} 里有 ${loose.length} 项没有归入作业的任务，用「${runId}/任务 id」指定一项${loose.length ? `：${loose.map(item => item.id).join('、')}` : ''}`)
          task = loose[0]
        }
        if (task.jobId === jobId) continue
        if (row.tasks.some(item => item.jobId === jobId)) settlePerTask(row)
        task.jobId = jobId
        task.jobVersion = job.version
        moved.push(`${runId}/${task.id}`)
        const run = files.get(runId) ?? upgradeRun(await readJson(path.join(runsDir, `${runId}.json`)))
        const definition = run?.plan?.tasks.find(item => item.id === task.id)
        if (definition) {
          definition.job = jobSnapshot(present(job, draft.jobs, draft.goals))
          files.set(runId, run)
        }
      }
      for (const { row } of imports) {
        if (!row.tasks.some(task => task.jobId)) throw fail('invalid-request', '导入的执行必须归入作业')
      }
      for (const [id, run] of files) await writeAtomic(path.join(runsDir, `${id}.json`), `${JSON.stringify(run)}\n`)
      return moved
    })
  }

  // Merge patches against the archived evidence, never against today's job
  // definition. Older clients sent already parsed row maps and epoch times;
  // normalize those too, then validate through the same report parser.
  function resultPatches(input, known, previous) {
    if (!Array.isArray(input) || input.length > 100) throw fail('invalid-request', 'goals 必须是最多 100 项的数组')
    const numeric = value => value === null || value === undefined || Number.isFinite(value)
    const seen = new Set()
    const given = input.map(item => {
      if (typeof item?.name !== 'string' || (item.note !== undefined && typeof item.note !== 'string')) throw fail('invalid-request', '目标名称与备注必须是文字')
      const name = text(item.name, '目标名称', { max: 80 })
      if (seen.has(name)) throw fail('invalid-request', `重复的目标「${name}」`)
      seen.add(name)
      const before = previous?.[name]
      const goal = known.find(entry => entry.name === name)
      const note = item.note === undefined ? before?.note : text(item.note, '目标备注', { optional: true, max: 8000 })
      if (!isTableGoal(goal)) {
        if (item.rows !== undefined) throw fail('invalid-request', `「${name}」不是表格目标`)
        if (!numeric(item.number)) throw fail('invalid-request', `${name}.number 必须是数值或 null`)
        if (item.value !== undefined && typeof item.value !== 'string') throw fail('invalid-request', `${name}.value 必须是文字`)
        const updated = { ...before, ...item, name, note }
        if (updated.status === 'untested' && item.status === undefined && (item.number != null || item.value !== undefined)) throw fail('invalid-request', '未测成的目标需要同时更正状态')
        return updated
      }
      const legacy = item.rows && typeof item.rows === 'object' && !Array.isArray(item.rows)
      const rows = legacy ? Object.values(item.rows) : item.rows
      if (!Array.isArray(rows) || !rows.length || rows.length > 200) throw fail('invalid-request', `「${name}」需提供 1 至 200 行`)
      const ids = new Set()
      return { name, note, rows: rows.map(row => {
        const key = parseKey(goal, row?.key ?? row?.case, `${name}.key`)
        const id = rowId(goal, key)
        if (ids.has(id)) throw fail('invalid-request', `「${name}」重复的行「${id}」`)
        ids.add(id)
        const old = before?.rows?.[id]
        if (row.values !== undefined && (!row.values || typeof row.values !== 'object' || Array.isArray(row.values))) throw fail('invalid-request', 'values 必须是指标名称到数值的对象')
        if (!Object.values(row.values ?? {}).every(numeric)) throw fail('invalid-request', '指标值必须是数值或 null')
        if (row.note !== undefined && typeof row.note !== 'string') throw fail('invalid-request', '行备注必须是文字')
        if (old?.status === 'untested' && row.status === undefined && Object.keys(row.values ?? {}).length) throw fail('invalid-request', '未测成的行需要同时更正状态')
        return {
          key, status: row.status ?? old?.status,
          values: { ...old?.values, ...row.values },
          note: row.note === undefined ? old?.note : text(row.note, '行备注', { optional: true, max: 2000 }),
        }
      }) }
    })
    return parseGoalResults(given, known)
  }

  /** Change only the archived team copy. Never change the active plan or local Worker log. */
  function editResults(runId, taskId, { goals = [], revision, summary, report, runSummary, runReport }) {
    return mutate(async draft => {
      const row = draft.runs.find(item => item.runId === runId)
      if (!row || !row.tasks.some(item => item.jobId)) throw fail('unknown-run', `没有团队执行记录 ${runId}`)
      const file = path.join(runsDir, `${runId}.json`)
      const run = upgradeRun(await readJson(file))
      if (!run || run.id !== runId || !['finished', 'stopped'].includes(run.status)) throw fail('invalid-state', '缺少已结束的完整执行记录')
      const field = (value, label, max, optional = false) => {
        if (typeof value !== 'string') throw fail('invalid-request', `${label} 必须是文字`)
        return text(value, label, { max, optional })
      }
      if (runSummary !== undefined) row.summary = run.plan.summary = field(runSummary, '轮次摘要', 10000)
      if (runReport !== undefined) {
        run.finalReport = field(runReport, '最终报告', 200000)
        row.hasFinalReport = true
      }
      const task = row.tasks.find(item => item.id === taskId)
      if (!Array.isArray(goals)) throw fail('invalid-request', 'goals 必须是数组')
      if (goals.length || revision != null || summary !== undefined || report !== undefined) {
        const state = run.tasks[taskId]
        if (!task?.jobId || !state) throw fail('unknown-task', '请指定一个已经归入作业的任务')
        if (task.status !== 'accepted' || state.status !== 'accepted') throw fail('invalid-state', '只能更正已经验收的作业任务')
        if (summary !== undefined || report !== undefined) {
          const result = latestResult(state)
          if (!result) throw fail('invalid-state', '该任务没有已验收的报告')
          if (summary !== undefined) result.summary = field(summary, '任务总结', 12000)
          if (report !== undefined) result.details = field(report, '任务报告', 120000, true)
        }
        if (goals.length || revision != null) {
          const snapshot = run.plan.tasks.find(item => item.id === taskId)?.job
          const results = resultPatches(goals, snapshot?.goals ?? shown(task.jobId)?.goals ?? [], task.goals)
          const code = parseRevision(typeof revision?.committedAt === 'number'
            ? { ...revision, committedAt: new Date(revision.committedAt).toJSON() ?? 'invalid' } : revision)
          correctEvidence(task, results, code)
          // Worker reports inherit an empty table comment; an explicit edit can clear it.
          for (const result of results) if (result.rows) task.goals[result.name].note = result.note
          state.goals = task.goals
          state.revision = task.revision
        }
      } else if (runSummary === undefined && runReport === undefined) throw fail('invalid-request', '没有要更正的内容')
      row.editVersion = (row.editVersion ?? 0) + 1
      await writeAtomic(file, `${JSON.stringify(run)}\n`)
      return structuredClone(task ?? null)
    })
  }

  /** Index an ended run. Called while its Session's record is being committed. */
  function record(row) {
    return mutate(draft => {
      draft.runs = draft.runs.filter(item => item.runId !== row.runId)
      draft.runs.push(row)
      // Colleagues' runs arrive late: rows stay in the order they ended.
      draft.runs.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
    })
  }

  /** What tells two definitions of a job apart; its version and change log don't. */
  const definitionKey = job => JSON.stringify([job.conditions, job.doc, job.cases, job.archivedAt ?? null, job.old ?? null])

  /**
   * For the wiki sync (`ledger-sync.js`): everything as it is, and writes that
   * take a colleague's copy, checked like a Router's save. Each write takes
   * `check(current)`, run on the ledger's queue: when it says no, the local
   * item moved on since it was read, nothing is written and null comes back.
   */
  const sync = {
    restoreDefinitions,
    features: () => structuredClone(features),
    declined: () => structuredClone(declined),
    /** A declined combination as the wiki has it, by its id. */
    putDeclined(input, { check = null }) {
      return mutate(draft => {
        const fields = parseDeclined(input)
        const current = draft.declined.find(item => item.id === input.id) ?? null
        if (check && !check(current && structuredClone(current))) return null
        const now = Date.now()
        if (current) Object.assign(current, fields, { updatedAt: now })
        else draft.declined.push({ id: input.id, ...fields, createdAt: Number.isFinite(input.createdAt) ? input.createdAt : now, updatedAt: now })
        return structuredClone(current ?? draft.declined.at(-1))
      })
    },
    dropDeclined(id, { check = null }) {
      return mutate(draft => {
        const at = draft.declined.findIndex(item => item.id === id)
        if (at === -1) return true
        if (check && !check(structuredClone(draft.declined[at]))) return null
        draft.declined.splice(at, 1)
        return true
      })
    },
    /** Archived jobs too: archiving goes to the wiki as a flag, the page stays. As stored: their goals are the team's. */
    jobs: () => structuredClone(jobs),
    goals: () => structuredClone(goals),
    rows: () => structuredClone(runs),
    readRun: async runId => upgradeRun(await readJson(path.join(runsDir, `${runId}.json`)).catch(() => null)),
    /** `replaces`: the name the feature had here, when its page was renamed on the wiki. */
    putFeature(input, { replaces = null, note, check = null }) {
      return mutate(draft => {
        const fields = parseFeature(input)
        const at = draft.features.findIndex(item => item.name === (replaces ?? fields.name))
        const current = at === -1 ? null : draft.features[at]
        if (check && !check(current && structuredClone(current))) return null
        // A rule written on the wiki holds for every live job, as one the Router saves does: else it is the page's error.
        const inUse = namesInUse(draft.jobs)
        const unfit = draft.jobs.filter(job => !job.archivedAt && misfits([fields], job.conditions, { inUse, unnamed: false }).length)
        if (unfit.length) throw fail('invalid-request', `作业${unfit.map(job => `「${jobLabel(job.conditions)}」`).join('')}不符合特性「${fields.name}」的规则：${misfits([fields], unfit[0].conditions, { inUse, unnamed: false }).join('；')}，先改好作业`)
        const now = Date.now()
        if (current) Object.assign(current, fields, { updatedAt: now, changes: [...(current.changes ?? []), { at: now, note }].slice(-MAX_CHANGES) })
        else draft.features.push({ ...fields, changes: [{ at: now, note }], createdAt: now, updatedAt: now })
        refuseDegradation(draft.goals, draft.features)
        return structuredClone(current ?? draft.features.at(-1))
      })
    },
    dropFeature(name, { check = null }) {
      return mutate(draft => {
        const at = draft.features.findIndex(item => item.name === name)
        if (at === -1) return true
        if (check && !check(structuredClone(draft.features[at]))) return null
        draft.features.splice(at, 1)
        refuseDegradation(draft.goals, draft.features)
        return true
      })
    },
    /**
     * A job as the wiki has it. A changed definition is a new version, the one
     * it replaces kept like any save: the wiki's number when it is ahead, else
     * the next one here (an edit made on the wiki), which then goes back.
     */
    putJob(input, { note, check = null }) {
      return mutate(async draft => {
        const now = Date.now()
        // A page from before a job was its conditions reads as one now.
        const given = upgrade({ ...input, doc: input?.doc ?? '' })
        const old = given.old && typeof given.old.name === 'string' && Array.isArray(given.old.goals) ? { name: given.old.name, goals: given.old.goals } : null
        const fields = {
          conditions: parseConditions(given.conditions),
          doc: text(given.doc, 'doc', { max: 50_000, optional: true }),
          cases: withCases({}, parseJobCases(given.cases, draft.goals)),
          archivedAt: Number.isFinite(given.archivedAt) ? given.archivedAt : null,
          old,
        }
        const version = Number.isInteger(input?.version) && input.version > 0 ? input.version : 1
        const changes = Array.isArray(input?.changes) ? input.changes.filter(item => item && typeof item.note === 'string').slice(-MAX_CHANGES) : []
        const current = draft.jobs.find(item => item.id === input.id) ?? null
        if (check && !check(current && structuredClone(current))) return null
        // Conditions written on the wiki keep the features' rules and the declined combinations, as the Router's do: else it is the page's error.
        if (!fields.archivedAt && (!current || conditionKey(current.conditions) !== conditionKey(fields.conditions))) {
          refuseMisfits(draft.features, fields.conditions, namesInUse(draft.jobs, fields.conditions, input.id))
          refuseDeclined(draft.declined, fields.conditions)
        }
        if (!current) {
          const created = { id: input.id, ...fields, version, changes, createdAt: input.createdAt ?? now, updatedAt: now }
          draft.jobs.push(created)
          return structuredClone(created)
        }
        if (definitionKey(current) === definitionKey(fields)) {
          // Only the bookkeeping differs: the higher version's wins.
          if (version > current.version) Object.assign(current, { version, changes })
          return structuredClone(current)
        }
        await writeAtomic(path.join(dir, 'jobs', current.id, `${current.version}.json`), `${JSON.stringify(current)}\n`)
        if (version > current.version) Object.assign(current, fields, { version, changes, updatedAt: now })
        else {
          const next = current.version + 1
          Object.assign(current, fields, { version: next, updatedAt: now, changes: [...current.changes, { at: now, version: next, note }].slice(-MAX_CHANGES) })
        }
        return structuredClone(current)
      })
    },
    /** A job whose page went from the wiki is archived here: kept, can be taken back. */
    dropJob(id, { note, check = null }) {
      return mutate(draft => {
        const job = draft.jobs.find(item => item.id === id)
        if (!job || job.archivedAt) return true
        if (check && !check(structuredClone(job))) return null
        const now = Date.now()
        job.archivedAt = now
        job.changes = [...job.changes, { at: now, version: job.version, note: `归档：${note}` }].slice(-MAX_CHANGES)
        return true
      })
    },
    /**
     * A team goal as the wiki has it; `replaces`: the name it had here, when
     * its page was renamed on the wiki, the jobs' rows following it. Rows a
     * page from before lists go to the jobs, as at load. A shape a live job's
     * rows no longer fit is refused: those are changed here, with the rows.
     */
    putGoal(input, { replaces = null, note, check = null }) {
      return mutate(async draft => {
        const fields = parseTeamGoal(input)
        refuseDegradation([fields], draft.features)
        const was = replaces ?? fields.name
        const at = draft.goals.findIndex(item => item.name === was)
        const current = at === -1 ? null : draft.goals[at]
        if (check && !check(current && structuredClone(current))) return null
        const now = Date.now()
        const listing = draft.jobs.filter(job => job.cases[was])
        const unfit = listing.filter(job => !job.archivedAt && (!isTableGoal(fields) || !attempt(() => parseRows(fields, job.cases[was], 'cases'))))
        if (unfit.length) throw fail('invalid-request', `作业${unfit.map(job => `「${jobLabel(job.conditions)}」`).join('')}自己列了「${was}」的行，和这里的定义对不上；这样的改动请在夜班里让 Router 改（连同各作业的行）`)
        for (const job of listing) {
          const rows = isTableGoal(fields) ? attempt(() => parseRows(fields, job.cases[was], 'cases')) ?? [] : []
          const cases = withCases(withCases(job.cases, { [was]: [] }), { [fields.name]: rows })
          if (JSON.stringify(cases) !== JSON.stringify(job.cases)) await revise(job, { cases }, `团队目标「${was}」在 wiki 上改了：${note}`, now)
        }
        if (isTableGoal(fields) && input?.cases?.length) spreadCases([{ ...fields, cases: parseRows(fields, input.cases, 'cases') }], draft.jobs)
        const goal = { ...fields, changes: [...(current?.changes ?? []), { at: now, note }].slice(-MAX_CHANGES), createdAt: current?.createdAt ?? input.createdAt ?? now, updatedAt: now }
        if (current) draft.goals[at] = goal
        else draft.goals.push(goal)
        return structuredClone(goal)
      })
    },
    dropGoal(name, { check = null }) {
      return mutate(draft => {
        const at = draft.goals.findIndex(item => item.name === name)
        if (at === -1) return true
        if (check && !check(structuredClone(draft.goals[at]))) return null
        draft.goals.splice(at, 1)
        return true
      })
    },
    /** A run another machine ended (or filed differently since): its row, and its whole record when the page has it. */
    putExecution(row, run, { check = null }) {
      return mutate(async draft => {
        const current = draft.runs.find(item => item.runId === row.runId) ?? null
        if (check && !check(current && structuredClone(current))) return null
        if (run) await writeAtomic(path.join(runsDir, `${row.runId}.json`), `${JSON.stringify(run)}\n`)
        draft.runs = draft.runs.filter(item => item.runId !== row.runId)
        draft.runs.push(row)
        draft.runs.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
        return structuredClone(row)
      })
    },
  }

  /** Rows newest first, optionally only one Session's. */
  function list({ sessionId } = {}) {
    return runs.filter(row => sessionId === undefined || row.sessionId === sessionId).slice().reverse()
  }

  /** Rows with work filed under no job (其他), newest first. */
  function other() {
    return runs.filter(row => row.tasks.some(task => !task.jobId)).slice().reverse()
  }

  /**
   * A job's executions newest first (a run's later task first), each with
   * `ordinal`: its place among the job's executions, oldest first. Run numbers count per Session, so they
   * repeat within a job; this doesn't.
   */
  function executions(jobId) {
    const found = []
    for (const row of runs) {
      for (const execution of executionsOf(row, jobId)) found.push({ ...execution, ordinal: found.length + 1 })
    }
    return found.reverse()
  }

  /**
   * What a task is compared with: the latest finished execution of its job,
   * or, for a task filed under 其他, the same task of the same plan. Stopped
   * runs never count. Has the compared `tasks`, `endedAt` and `ordinal`.
   */
  function baseline({ jobId, planId, taskId, excludeRunId = null }) {
    if (jobId) return structuredClone(executions(jobId).find(item => item.runId !== excludeRunId && item.status === 'finished') ?? null)
    for (let index = runs.length - 1; index >= 0; index -= 1) {
      const row = runs[index]
      if (row.runId === excludeRunId || row.status !== 'finished' || row.planId !== planId) continue
      const task = row.tasks.find(item => item.id === taskId && !item.jobId)
      if (task) return structuredClone({ ...row, ordinal: null, tasks: [task] })
    }
    return null
  }

  /**
   * Each goal's latest accepted result before `excludeRunId`'s run, newest
   * executions first: `{ [goal]: { ...result, runId, revision, endedAt } }`.
   * With `before`, only executions that ended before then count (a past run's own baseline).
   * A table goal's rows are each the latest of their case (`foldLatest`).
   */
  function latestGoals(jobId, { excludeRunId = null, before = null } = {}) {
    const latest = {}
    for (const execution of executions(jobId)) {
      if (execution.runId === excludeRunId || (before !== null && execution.endedAt >= before)) continue
      for (const [name, result] of Object.entries(execution.goals)) {
        foldLatest(latest, name, result, { runId: execution.runId, executionId: execution.executionId, endedAt: execution.endedAt, ordinal: execution.ordinal })
      }
    }
    return latest
  }

  return {
    load,
    // The client reuses the native queries without ever loading local definitions.
    ...(memoryOnly && { replaceSnapshot(snapshot) {
      ;({ jobs, features, goals, declined, runs } = snapshot)
      emit()
    } }),
    job: id => shown(id),
    /** By name (or id); throws `unknown-job` listing the names there are. */
    resolve: ref => find(jobs.map(job => present(job, jobs, goals)), ref),
    /** An archived job by id or conditions; throws listing the archived ones. */
    resolveArchived: ref => findArchived(jobs.map(job => present(job, jobs, goals)), ref),
    matching,
    /** Live jobs; `archived` gives the archived ones instead, the merged left out. */
    jobs: ({ archived = false } = {}) => jobs.filter(item => Boolean(item.archivedAt) === archived && !isMerged(item)).map(job => present(job, jobs, goals)),
    setArchived,
    saveJob,
    saveGoal,
    merge,
    jobVersion,
    /** The team's goals, in order. */
    goals: () => structuredClone(goals),
    /** The features, in the order they were made. */
    features: () => structuredClone(features),
    saveFeature,
    /** The combinations the team doesn't want as jobs, in the order they were declined. */
    declined: () => structuredClone(declined),
    decline,
    /** The combinations of the jobs' values without a job, none declined (`gapsOf`). */
    gaps: () => structuredClone(gapsOf(jobs, declined, features)),
    fill,
    /** The live jobs breaking a feature's rules (old jobs from before a feature, edits from the wiki), each with what is wrong. */
    broken: () => [...brokenJobs(jobs, features)].map(([id, wrong]) => ({ job: present(byId(id), jobs, goals), wrong })),
    /** What a job is asked at each execution, by the features as they are now. */
    jobInputs: job => structuredClone(inputsOf(job, features)),
    attach,
    editResults,
    record,
    list,
    other,
    executions,
    row: runId => structuredClone(runs.find(item => item.runId === runId) ?? null),
    baseline,
    latestGoals,
    sync,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
