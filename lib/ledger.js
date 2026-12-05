import { randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'

import { writeAtomic } from './atomic.js'
import { applyGoals, fail, summarizeRun, text, upgradeRun } from './model.js'
import { foldLatest, parseKey, rowId } from './table-goal.js'

/**
 * The cross-Session ledger: jobs and every ended run, whichever Session ran it.
 *
 * - `jobs.json`: the jobs. A job is the stable description of one piece of
 *   recurring work, written and grown by the Routers: the service it is about,
 *   the conditions it runs under (another machine or branch is another job),
 *   the goals whose results line up across runs, and a free Markdown document
 *   (criteria, constraints, how to fill the results). The name says what the
 *   work is; the conditions say where and on what, so jobs may share a name and
 *   a job is its name plus its conditions. Routers name a job by its name when
 *   that is unambiguous, else by its id. Every save bumps `version` and keeps
 *   the version it replaced in `jobs/<id>/<version>.json`. A deleted job keeps
 *   its definition and history (`deletedAt`) and can be restored.
 * - `features.json`: the features conditions are named after (机器, 分支…),
 *   shared by every job with a condition of that name. A feature may take an
 *   input at each execution (`input`, how to fill it): a job with
 *   机器 = xxx 2机 is told at each execution which two machines, so another
 *   machine is not another job and no address is written into the job.
 * - `runs/index.json`: one row per ended run (`summarizeRun`), newest last, tagged with
 *   the Session that ran it; each of its tasks carries its job (null = 其他) and
 *   the goal results accepted for it. Full runs stay in `runs/<runId>.json`.
 *
 * A job's execution is its task in one run: a job's history is read off the
 * rows, never stored apart. The Host files a task under whatever job the plan
 * names for it; it never guesses one, and it checks names only against what
 * exists, the way it checks task ids. Each job, and 其他, keeps its latest
 * MAX_PER_JOB runs.
 */

const VERSION = 3
const MAX_PER_JOB = 100
const MAX_JOBS = 500
const MAX_CHANGES = 20
const MAX_CONDITIONS = 20
const MAX_GOALS = 40
const MAX_CASES = 200
const MAX_KEYS = 10
const MAX_METRICS = 20
const MAX_FEATURES = 200

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (cause) {
    if (cause?.code === 'ENOENT') return null
    throw cause
  }
}

/** A job from an older layout gets the fields it lacks: its description becomes the document. */
function upgrade(job) {
  return {
    id: job.id,
    name: job.name,
    service: job.service ?? '',
    conditions: Array.isArray(job.conditions) ? job.conditions : [],
    goals: Array.isArray(job.goals) ? job.goals : [],
    doc: job.doc ?? job.description ?? '',
    version: job.version ?? 1,
    changes: Array.isArray(job.changes) ? job.changes : [],
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    deletedAt: job.deletedAt ?? null,
  }
}

/** Conditions in one line, order-free, for telling jobs of one name apart. */
const conditionKey = conditions => conditions.map(item => `${item.name}=${item.value}`).sort().join('\n')
const conditionText = job => (job.conditions.length ? job.conditions.map(item => `${item.name} = ${item.value}`).join('，') : '无条件')

/**
 * What a plan keeps of a job: the definition it was planned against, and the
 * inputs its features asked at each execution then (`inputsOf`).
 */
export function jobSnapshot(job, inputs = []) {
  return { id: job.id, name: job.name, version: job.version, service: job.service, conditions: job.conditions, goals: job.goals, inputs }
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

/** One job's execution in a row: its task there (older runs may hold several), goals merged, first revision. */
function executionOf(row, jobId) {
  const tasks = row.tasks.filter(task => task.jobId === jobId)
  if (tasks.length === 0) return null
  const goals = {}
  let revision = null
  for (const task of tasks) {
    Object.assign(goals, task.goals ?? {})
    revision ??= task.revision ?? null
  }
  const { tasks: _all, ...head } = row
  return { ...head, jobId, jobVersion: tasks[0].jobVersion ?? null, taskIds: tasks.map(task => task.id), title: tasks[0].title, goals, revision, inputs: tasks[0].inputs ?? {}, scope: tasks[0].scope ?? null, tasks }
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
 * A goal: plain (one result), or a table (`kind: 'table'`): rows identified by
 * their `keys` columns together, columns its `metrics`; `cases` the known rows
 * in order, `open` whether others are taken too (always, when none are listed).
 * A case is an object of key values; with one key column a plain string will do.
 */
const parseGoals = input => namedList(input, 'goals', MAX_GOALS, (item, field) => {
  const goal = { name: text(item?.name, `${field}.name`, { max: 80 }), note: text(item?.note, `${field}.note`, { max: 1_000, optional: true }) }
  const kind = String(item?.kind ?? '').trim()
  if (!kind || kind === 'plain') return goal
  if (kind !== 'table') throw fail('invalid-request', `${field}.kind 只能是 plain 或 table`)
  if (!Array.isArray(item.keys) || item.keys.length === 0) throw fail('invalid-request', `${field}.keys：表格目标要列出 key 列（合起来确定一行的那几列，如 并发、输入长度）`)
  const keys = namedList(item.keys, `${field}.keys`, MAX_KEYS, (column, at) => ({ name: text(column?.name ?? column, `${at}.name`, { max: 40 }) }))
  if (!Array.isArray(item.metrics) || item.metrics.length === 0) throw fail('invalid-request', `${field}.metrics：表格目标要列出指标`)
  const metrics = namedList(item.metrics, `${field}.metrics`, MAX_METRICS, (metric, at) => {
    const better = String(metric?.better ?? '').trim()
    if (better && better !== 'lower' && better !== 'higher') throw fail('invalid-request', `${at}.better 只能是 lower 或 higher`)
    return { name: text(metric?.name, `${at}.name`, { max: 40 }), unit: text(metric?.unit, `${at}.unit`, { max: 20, optional: true }), better }
  })
  const clash = metrics.find(metric => keys.some(column => column.name === metric.name))
  if (clash) throw fail('invalid-request', `${field}：「${clash.name}」不能既是 key 列又是指标`)
  const table = { ...goal, kind: 'table', keys, metrics, open: item.open === true }
  const raw = item.cases ?? []
  if (!Array.isArray(raw) || raw.length > MAX_CASES) throw fail('invalid-request', `${field}.cases 最多 ${MAX_CASES} 行`)
  const cases = raw.map((entry, index) => parseKey(table, entry, `${field}.cases[${index}]`))
  const ids = cases.map(key => rowId(table, key))
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index)
  if (repeated) throw fail('invalid-request', `${field}.cases 里「${repeated}」重复`)
  return { ...table, cases }
})

/** A feature's fields as saved; its name is the condition name it stands for. */
function parseFeature(input) {
  return {
    name: text(input?.name, 'name', { max: 40 }),
    note: text(input?.note, 'note', { max: 1_000, optional: true }),
    input: text(input?.input, 'input', { max: 1_000, optional: true }),
  }
}

export function createLedger({ dir, logger }) {
  const jobsFile = path.join(dir, 'jobs.json')
  const featuresFile = path.join(dir, 'features.json')
  const runsDir = path.join(dir, 'runs')
  const indexFile = path.join(runsDir, 'index.json')
  let jobs = []
  let features = []
  let runs = []
  let queue = Promise.resolve()
  const listeners = new Set()

  /**
   * Load both files. The first time there is no index, the Sessions' own
   * history rows (the old layout) are imported under 其他, read from their
   * archived run files; state.json itself is left as it was. Rows from before
   * tasks had their own job are rebuilt from their run files.
   */
  async function load({ legacy = [] } = {}) {
    jobs = ((await readJson(jobsFile))?.jobs ?? []).map(upgrade)
    features = (await readJson(featuresFile))?.features ?? []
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
      const job = row.jobId ? byId(row.jobId) : null
      if (job && run.plan.tasks.every(task => !task.job)) {
        for (const task of run.plan.tasks) task.job = { ...jobSnapshot(job), version: row.jobVersion ?? job.version }
        await writeAtomic(file, `${JSON.stringify(run)}\n`).catch(cause => logger?.warn?.(`dsh-nightshift: 更新执行记录 ${row.runId} 失败：${cause?.message ?? cause}`))
      }
      return summarizeRun(run, row.sessionId ?? null)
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

  /** Serialize a change to jobs and runs, keep each job's latest runs, persist, notify. */
  function mutate(fn) {
    const operation = queue.then(async () => {
      const draft = { jobs: structuredClone(jobs), features: structuredClone(features), runs: structuredClone(runs) }
      const result = await fn(draft)
      // A run goes once none of its jobs (or 其他) still counts it among their latest.
      const kept = new Map()
      const dropped = []
      for (let index = draft.runs.length - 1; index >= 0; index -= 1) {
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
      await writeAtomic(indexFile, `${JSON.stringify({ version: VERSION, runs: draft.runs })}\n`)
      jobs = draft.jobs
      features = draft.features
      runs = draft.runs
      dropped.forEach(runId => void rm(path.join(runsDir, `${runId}.json`), { force: true }).catch(() => undefined))
      emit()
      return result
    })
    queue = operation.catch(() => undefined)
    return operation
  }

  const byId = id => jobs.find(item => item.id === id) ?? null

  /**
   * A live job by its id, or by its name when only one job has it. Unknown,
   * deleted and ambiguous references are refused with what there is.
   */
  function find(list, ref) {
    const value = String(ref ?? '').trim()
    const live = list.filter(item => !item.deletedAt)
    const byKey = live.find(item => item.id === value)
    if (byKey) return byKey
    const named = live.filter(item => item.name === value)
    if (named.length === 1) return named[0]
    if (named.length > 1) {
      throw fail('ambiguous-job', `有 ${named.length} 个作业叫「${value}」，用 id 指定：${named.map(item => `${item.id}（${conditionText(item)}）`).join('；')}`)
    }
    if (list.some(item => item.deletedAt && (item.id === value || item.name === value))) {
      throw fail('unknown-job', `作业「${value}」已被删除；要用它，请用户在夜班页面的「回收站」里恢复`)
    }
    const names = live.map(item => `「${item.name}」（${item.id}）`).join('')
    throw fail('unknown-job', `没有作业「${value}」。${names ? `现有作业：${names}` : '还没有任何作业'}（用 nightshift_jobs 查看）`)
  }

  /** A job is its name plus its conditions: no two live jobs may share both. */
  function checkUnique(list, job) {
    const twin = list.find(item => !item.deletedAt && item.id !== job.id && item.name === job.name && conditionKey(item.conditions) === conditionKey(job.conditions))
    if (twin) throw fail('invalid-state', `已经有一个条件相同的作业「${twin.name}」（${twin.id}，${conditionText(twin)}）；要改它就用 job 指定它，条件不同才是另一个作业`)
  }

  /**
   * Create a job (no `job`) or update the named one. Given fields replace the
   * old ones whole; every save records its `note` and bumps the version.
   */
  function saveJob(input) {
    const note = text(input?.note, 'note', { max: 1_000 })
    return mutate(async draft => {
      const now = Date.now()
      const fields = {}
      if (input.name !== undefined) fields.name = text(input.name, 'name', { max: 100 })
      if (input.service !== undefined) fields.service = text(input.service, 'service', { max: 200, optional: true })
      if (input.conditions !== undefined) fields.conditions = parseConditions(input.conditions)
      if (input.goals !== undefined) fields.goals = parseGoals(input.goals)
      if (input.doc !== undefined) fields.doc = text(input.doc, 'doc', { max: 50_000, optional: true })
      const current = input.job === undefined || input.job === null || input.job === '' ? null : find(draft.jobs, input.job)
      if (current) {
        if (Object.keys(fields).length === 0) throw fail('invalid-request', '更新作业至少需要 name、service、conditions、goals、doc 之一')
        checkUnique(draft.jobs, { ...current, ...fields })
        await writeAtomic(path.join(dir, 'jobs', current.id, `${current.version}.json`), `${JSON.stringify(current)}\n`)
        Object.assign(current, fields, { version: current.version + 1, updatedAt: now })
        current.changes = [...current.changes, { at: now, version: current.version, note }].slice(-MAX_CHANGES)
        return { ...structuredClone(current), created: false }
      }
      if (!fields.name) throw fail('invalid-request', '新建作业需要 name')
      if (draft.jobs.length >= MAX_JOBS) throw fail('invalid-state', `作业最多 ${MAX_JOBS} 个`)
      const created = {
        id: `job-${randomBytes(4).toString('hex')}`,
        name: fields.name,
        service: fields.service ?? '',
        conditions: fields.conditions ?? [],
        goals: fields.goals ?? [],
        doc: fields.doc ?? '',
        version: 1,
        changes: [{ at: now, version: 1, note }],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      }
      checkUnique(draft.jobs, created)
      draft.jobs.push(created)
      return { ...structuredClone(created), created: true }
    })
  }

  /**
   * Delete a job (`deleted` true) or restore it. Its definition and history
   * stay; a deleted job is out of the table and out of the Routers' reach.
   */
  function setDeleted(id, deleted, note) {
    return mutate(draft => {
      const job = draft.jobs.find(item => item.id === id)
      if (!job) throw fail('unknown-job', `没有作业 ${id}`)
      if (Boolean(job.deletedAt) === deleted) return structuredClone(job)
      if (!deleted) checkUnique(draft.jobs, job)
      const now = Date.now()
      job.deletedAt = deleted ? now : null
      job.changes = [...job.changes, { at: now, version: job.version, note: deleted ? `删除${note ? `：${note}` : ''}` : '恢复' }].slice(-MAX_CHANGES)
      return structuredClone(job)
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
    return mutate(draft => {
      const now = Date.now()
      const name = text(input?.name, 'name', { max: 40 })
      const users = draft.jobs.filter(job => !job.deletedAt && job.conditions.some(item => item.name === name)).map(job => structuredClone(job))
      const at = draft.features.findIndex(item => item.name === name)
      if (input?.delete === true) {
        if (at === -1) throw fail('invalid-request', `没有特性「${name}」`)
        const [gone] = draft.features.splice(at, 1)
        return { feature: gone, deleted: true, users }
      }
      if (at === -1) {
        if (draft.features.length >= MAX_FEATURES) throw fail('invalid-state', `特性最多 ${MAX_FEATURES} 个`)
        const created = { ...parseFeature(input), changes: [{ at: now, note: reason }], createdAt: now, updatedAt: now }
        draft.features.push(created)
        return { feature: structuredClone(created), created: true, users }
      }
      const current = draft.features[at]
      Object.assign(current, parseFeature({ name, note: input.note ?? current.note, input: input.input ?? current.input }), {
        updatedAt: now,
        changes: [...(current.changes ?? []), { at: now, note: reason }].slice(-MAX_CHANGES),
      })
      return { feature: structuredClone(current), created: false, users }
    })
  }

  /** A kept earlier version of a job's definition. */
  async function jobVersion(id, version) {
    const current = byId(id)
    if (current && current.version === Number(version)) return structuredClone(current)
    const kept = await readJson(path.join(dir, 'jobs', id, `${Number(version)}.json`))
    if (!kept) throw fail('unknown-job', `作业没有保留 v${version} 的定义`)
    return upgrade(kept)
  }

  /**
   * File earlier work under a job: each reference is `runId` (its one task
   * without a job) or `runId/taskId`. The run file's task gets the job too.
   */
  function attach(jobId, refs) {
    return mutate(async draft => {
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
        if (row.tasks.some(item => item.jobId === jobId)) throw fail('invalid-state', `执行 ${runId} 里已有任务归入作业「${job.name}」`)
        task.jobId = jobId
        task.jobVersion = job.version
        moved.push(`${runId}/${task.id}`)
        const file = path.join(runsDir, `${runId}.json`)
        const run = upgradeRun(await readJson(file).catch(() => null))
        const definition = run?.plan?.tasks.find(item => item.id === task.id)
        if (definition) {
          definition.job = jobSnapshot(job)
          await writeAtomic(file, `${JSON.stringify(run)}\n`)
        }
      }
      return moved
    })
  }

  /**
   * Change an ended run's accepted goal results or revision, as a Router edits
   * the record: its row, and its run file when this machine has it. `goals`
   * are parsed results, applied the way a report's are.
   */
  function editResults(runId, taskId, { goals, revision }) {
    return mutate(async draft => {
      const row = draft.runs.find(item => item.runId === runId)
      if (!row) throw fail('unknown-run', `没有执行记录 ${runId}`)
      const task = row.tasks.find(item => item.id === taskId)
      if (!task) throw fail('unknown-task', `执行 ${runId} 里没有任务 ${taskId}`)
      const at = Date.now()
      const file = path.join(runsDir, `${runId}.json`)
      const run = upgradeRun(await readJson(file).catch(() => null))
      if (run?.tasks?.[taskId]) {
        applyGoals(run.tasks[taskId], goals, revision, at)
        await writeAtomic(file, `${JSON.stringify(run)}\n`)
      }
      // The row's results each carry the task's revision, as summarizeRun files them.
      const bare = { goals: Object.fromEntries(Object.entries(task.goals ?? {}).map(([name, { revision: _revision, ...result }]) => [name, result])), revision: task.revision }
      applyGoals(bare, goals, revision, at)
      task.revision = bare.revision ?? null
      task.goals = Object.fromEntries(Object.entries(bare.goals).map(([name, result]) => [name, { ...result, revision: task.revision }]))
      return structuredClone(task)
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
  const definitionKey = job => JSON.stringify([job.name, job.service, job.conditions, job.goals, job.doc, job.deletedAt ?? null])

  /**
   * For the wiki sync (`ledger-sync.js`): everything as it is, and writes that
   * take a colleague's copy, checked like a Router's save. Each write takes
   * `check(current)`, run on the ledger's queue: when it says no, the local
   * item moved on since it was read, nothing is written and null comes back.
   */
  const sync = {
    features: () => structuredClone(features),
    /** Deleted jobs too: a deletion goes to the wiki as a flag, the page stays. */
    jobs: () => structuredClone(jobs),
    rows: () => structuredClone(runs),
    readRun: async runId => upgradeRun(await readJson(path.join(runsDir, `${runId}.json`)).catch(() => null)),
    /** `replaces`: the name the feature had here, when its page was renamed on the wiki. */
    putFeature(input, { replaces = null, note, check = null }) {
      return mutate(draft => {
        const fields = parseFeature(input)
        const at = draft.features.findIndex(item => item.name === (replaces ?? fields.name))
        const current = at === -1 ? null : draft.features[at]
        if (check && !check(current && structuredClone(current))) return null
        const now = Date.now()
        if (current) Object.assign(current, fields, { updatedAt: now, changes: [...(current.changes ?? []), { at: now, note }].slice(-MAX_CHANGES) })
        else draft.features.push({ ...fields, changes: [{ at: now, note }], createdAt: now, updatedAt: now })
        return structuredClone(current ?? draft.features.at(-1))
      })
    },
    dropFeature(name, { check = null }) {
      return mutate(draft => {
        const at = draft.features.findIndex(item => item.name === name)
        if (at === -1) return true
        if (check && !check(structuredClone(draft.features[at]))) return null
        draft.features.splice(at, 1)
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
        const fields = {
          name: text(input?.name, 'name', { max: 100 }),
          service: text(input?.service, 'service', { max: 200, optional: true }),
          conditions: parseConditions(input?.conditions ?? []),
          goals: parseGoals(input?.goals ?? []),
          doc: text(input?.doc, 'doc', { max: 50_000, optional: true }),
          deletedAt: Number.isFinite(input?.deletedAt) ? input.deletedAt : null,
        }
        const version = Number.isInteger(input?.version) && input.version > 0 ? input.version : 1
        const changes = Array.isArray(input?.changes) ? input.changes.filter(item => item && typeof item.note === 'string').slice(-MAX_CHANGES) : []
        const current = draft.jobs.find(item => item.id === input.id) ?? null
        if (check && !check(current && structuredClone(current))) return null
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
    /** A job whose page went from the wiki is deleted here: kept, restorable. */
    dropJob(id, { note, check = null }) {
      return mutate(draft => {
        const job = draft.jobs.find(item => item.id === id)
        if (!job || job.deletedAt) return true
        if (check && !check(structuredClone(job))) return null
        const now = Date.now()
        job.deletedAt = now
        job.changes = [...job.changes, { at: now, version: job.version, note: `删除：${note}` }].slice(-MAX_CHANGES)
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
   * A job's executions newest first, each with `ordinal`: its place among the
   * job's executions, oldest first. Run numbers count per Session, so they
   * repeat within a job; this doesn't.
   */
  function executions(jobId) {
    const found = []
    for (const row of runs) {
      const execution = executionOf(row, jobId)
      if (execution) found.push({ ...execution, ordinal: found.length + 1 })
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
        foldLatest(latest, name, result, { runId: execution.runId, endedAt: execution.endedAt, ordinal: execution.ordinal })
      }
    }
    return latest
  }

  return {
    load,
    job: id => structuredClone(byId(id)),
    /** By name (or id); throws `unknown-job` listing the names there are. */
    resolve: ref => structuredClone(find(jobs, ref)),
    /** Live jobs; `deleted` gives the deleted ones instead. */
    jobs: ({ deleted = false } = {}) => structuredClone(jobs.filter(item => Boolean(item.deletedAt) === deleted)),
    setDeleted,
    saveJob,
    jobVersion,
    /** The features, in the order they were made. */
    features: () => structuredClone(features),
    saveFeature,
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
