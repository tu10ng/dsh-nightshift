import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { fail, summarizeRun, text } from './model.js'

/**
 * The cross-Session ledger: jobs and every ended run, whichever Session ran it.
 *
 * - `jobs.json`: the jobs. A job is the stable description of one piece of
 *   recurring work, written and grown by the Routers: the service it is about,
 *   the conditions it runs under (another machine or branch is another job),
 *   the goals whose results line up across runs, and a free Markdown document
 *   (criteria, constraints, how to fill the results). Routers name a job by its
 *   name; the id is the Host's own key and never shown to them. Every save
 *   bumps `version` and keeps the version it replaced in `jobs/<id>/<version>.json`.
 * - `runs/index.json`: one row per ended run (`summarizeRun`), newest last, tagged with
 *   the Session that ran it and its job (null = 其他). Full runs stay in `runs/<runId>.json`.
 *
 * The Host files a run under whatever job its plan names; it never guesses one,
 * and it checks names only against what exists, the way it checks task ids.
 * Each job, and 其他, keeps its latest MAX_PER_JOB runs.
 */

const VERSION = 2
const MAX_PER_JOB = 100
const MAX_JOBS = 500
const MAX_CHANGES = 20
const MAX_CONDITIONS = 20
const MAX_GOALS = 40

async function writeAtomic(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, data, 'utf8')
    await rename(tmp, file)
  } catch (cause) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw cause
  }
}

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
  }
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

const parseGoals = input => namedList(input, 'goals', MAX_GOALS, (item, field) => ({
  name: text(item?.name, `${field}.name`, { max: 80 }),
  note: text(item?.note, `${field}.note`, { max: 1_000, optional: true }),
}))

export function createLedger({ dir, logger }) {
  const jobsFile = path.join(dir, 'jobs.json')
  const runsDir = path.join(dir, 'runs')
  const indexFile = path.join(runsDir, 'index.json')
  let jobs = []
  let runs = []
  let queue = Promise.resolve()
  const listeners = new Set()

  /**
   * Load both files. The first time there is no index, the Sessions' own
   * history rows (the old layout) are imported under 其他, read from their
   * archived run files; state.json itself is left as it was.
   */
  async function load({ legacy = [] } = {}) {
    jobs = ((await readJson(jobsFile))?.jobs ?? []).map(upgrade)
    const index = await readJson(indexFile)
    if ([1, VERSION].includes(index?.version) && Array.isArray(index.runs)) {
      runs = index.runs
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
      const draft = { jobs: structuredClone(jobs), runs: structuredClone(runs) }
      const result = await fn(draft)
      const kept = new Map()
      const dropped = []
      for (let index = draft.runs.length - 1; index >= 0; index -= 1) {
        const key = draft.runs[index].jobId ?? ''
        const count = (kept.get(key) ?? 0) + 1
        kept.set(key, count)
        if (count > MAX_PER_JOB) dropped.push(draft.runs[index].runId)
      }
      if (dropped.length > 0) draft.runs = draft.runs.filter(row => !dropped.includes(row.runId))
      await writeAtomic(jobsFile, `${JSON.stringify({ version: VERSION, jobs: draft.jobs })}\n`)
      await writeAtomic(indexFile, `${JSON.stringify({ version: VERSION, runs: draft.runs })}\n`)
      jobs = draft.jobs
      runs = draft.runs
      dropped.forEach(runId => void rm(path.join(runsDir, `${runId}.json`), { force: true }).catch(() => undefined))
      emit()
      return result
    })
    queue = operation.catch(() => undefined)
    return operation
  }

  const byId = id => jobs.find(item => item.id === id) ?? null

  /** A job by its name (or the Host's id); an unknown one is refused with the names there are. */
  function find(list, ref) {
    const value = String(ref ?? '').trim()
    const found = list.find(item => item.name === value) ?? list.find(item => item.id === value)
    if (found) return found
    const names = list.map(item => `「${item.name}」`).join('')
    throw fail('unknown-job', `没有作业「${value}」。${names ? `现有作业：${names}` : '还没有任何作业'}（用 nightshift_jobs 查看）`)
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
      if (input.service !== undefined) fields.service = text(input.service, 'service', { max: 200 })
      if (input.conditions !== undefined) fields.conditions = parseConditions(input.conditions)
      if (input.goals !== undefined) fields.goals = parseGoals(input.goals)
      if (input.doc !== undefined) fields.doc = text(input.doc, 'doc', { max: 50_000, optional: true })
      const current = input.job === undefined || input.job === null || input.job === '' ? null : find(draft.jobs, input.job)
      if (fields.name && draft.jobs.some(item => item.name === fields.name && item.id !== current?.id)) {
        throw fail('invalid-state', `已经有叫「${fields.name}」的作业；要改它就用 job 指定它`)
      }
      if (current) {
        if (Object.keys(fields).length === 0) throw fail('invalid-request', '更新作业至少需要 name、service、conditions、goals、doc 之一')
        await writeAtomic(path.join(dir, 'jobs', current.id, `${current.version}.json`), `${JSON.stringify(current)}\n`)
        Object.assign(current, fields, { version: current.version + 1, updatedAt: now })
        current.changes = [...current.changes, { at: now, version: current.version, note }].slice(-MAX_CHANGES)
        return { ...structuredClone(current), created: false }
      }
      if (!fields.name) throw fail('invalid-request', '新建作业需要 name')
      if (!fields.service) throw fail('invalid-request', '新建作业需要 service（这项工作针对的服务或对象）')
      if (draft.jobs.length >= MAX_JOBS) throw fail('invalid-state', `作业最多 ${MAX_JOBS} 个`)
      const created = {
        id: `job-${randomBytes(4).toString('hex')}`,
        name: fields.name,
        service: fields.service,
        conditions: fields.conditions ?? [],
        goals: fields.goals ?? [],
        doc: fields.doc ?? '',
        version: 1,
        changes: [{ at: now, version: 1, note }],
        createdAt: now,
        updatedAt: now,
      }
      draft.jobs.push(created)
      return { ...structuredClone(created), created: true }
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

  /** File earlier runs under a job (or back under 其他 with null). */
  function attach(jobId, runIds) {
    return mutate(draft => {
      if (jobId !== null && !draft.jobs.some(item => item.id === jobId)) throw fail('unknown-job', `没有作业 ${jobId}`)
      const moved = []
      for (const runId of runIds) {
        const row = draft.runs.find(item => item.runId === runId)
        if (!row) throw fail('unknown-run', `没有执行记录 ${runId}`)
        row.jobId = jobId
        moved.push(row.runId)
      }
      return moved
    })
  }

  /** Index an ended run. Called while its Session's record is being committed. */
  function record(row) {
    return mutate(draft => {
      draft.runs = draft.runs.filter(item => item.runId !== row.runId)
      draft.runs.push(row)
    })
  }

  /**
   * A row with `ordinal`: its place among its job's runs, oldest first. Run
   * numbers count per Session, so they repeat within a job; this doesn't.
   */
  function numbered(row) {
    if (!row.jobId) return { ...row, ordinal: null }
    let ordinal = 0
    for (const item of runs) {
      if (item.jobId === row.jobId) ordinal += 1
      if (item.runId === row.runId) break
    }
    return { ...row, ordinal }
  }

  /** Rows newest first. `jobId` undefined = all, null = 其他. */
  function list({ jobId, sessionId } = {}) {
    return runs
      .map(numbered)
      .filter(row => jobId === undefined || (row.jobId ?? null) === jobId)
      .filter(row => sessionId === undefined || row.sessionId === sessionId)
      .slice()
      .reverse()
  }

  /**
   * What a run is compared with: the latest finished run of the same job, or,
   * for work filed under 其他, of the same plan. Stopped runs never count.
   */
  function baseline({ jobId, planId, excludeRunId = null }) {
    for (let index = runs.length - 1; index >= 0; index -= 1) {
      const row = runs[index]
      if (row.runId === excludeRunId || row.status !== 'finished') continue
      if (jobId ? row.jobId === jobId : !row.jobId && row.planId === planId) return structuredClone(numbered(row))
    }
    return null
  }

  /**
   * Each goal's latest accepted result before `excludeRunId`'s run, newest
   * runs first: `{ [goal]: { ...result, runId, revision, endedAt } }`.
   */
  function latestGoals(jobId, { excludeRunId = null } = {}) {
    const latest = {}
    for (let index = runs.length - 1; index >= 0; index -= 1) {
      const row = runs[index]
      if (row.jobId !== jobId || row.runId === excludeRunId) continue
      for (const [name, result] of Object.entries(row.goals ?? {})) {
        latest[name] ??= { ...result, runId: row.runId, endedAt: row.endedAt }
      }
    }
    return latest
  }

  return {
    load,
    job: id => structuredClone(byId(id)),
    /** By name (or id); throws `unknown-job` listing the names there are. */
    resolve: ref => structuredClone(find(jobs, ref)),
    jobs: () => structuredClone(jobs),
    saveJob,
    jobVersion,
    attach,
    record,
    list,
    row: runId => {
      const found = runs.find(item => item.runId === runId)
      return found ? structuredClone(numbered(found)) : null
    },
    baseline,
    latestGoals,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
