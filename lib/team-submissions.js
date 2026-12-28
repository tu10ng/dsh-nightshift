import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { writeAtomic } from './atomic.js'
import { fail } from './model.js'
import { settingsDomain } from './team-settings.js'
import { parseResourcePool } from './nightly.js'
import { validatedTasks } from './submitted-tasks.js'

const invalid = message => { throw fail('invalid-request', message) }
const conflict = () => { throw fail('conflict', '作业单已变化，请刷新后核对') }
const terminal = status => ['done', 'not-run', 'retracted'].includes(status)
const uuid = id => {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) invalid('作业单和批次需要 UUID')
  return id
}
function string(value, limit, required = false) {
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) invalid(`作业单字段格式错误或超过 ${limit} 字`)
  return value.trim()
}
function list(value, limit, allowEmpty = false) {
  if (!Array.isArray(value) || (!allowEmpty && !value.length) || value.length > limit) invalid(`作业单列表格式错误或超过 ${limit} 项`)
  return value
}

// jobs is only a display projection; a submission may contain several tasks for
// one job or no jobs at all. Never reconstruct executable tasks from jobs/text.
function content(args, shared) {
  if (!shared?.runner) throw fail('invalid-state', '请先在团队夜航设置中指定执行机')
  const text = string(args.text ?? '', 50_000)
  const title = string(args.title ?? '', 120)
  const machineFeature = string(args.machineFeature, 40, true)
  if (machineFeature !== shared.machineFeature) invalid('机器特性已变更，请重新规划')
  const pool = parseResourcePool(args.machines, args.machineCards)
  if (!pool.machines.length || !isDeepStrictEqual(args.machines, pool.machines)) invalid('请为作业单指定有效的授权机器')
  const tasks = validatedTasks(args.tasks, { ...pool, machineFeature })
  const jobs = tasks.filter(task => task.job).map(({ job, inputs, scope }) => ({
    id: job.id, name: job.name, scope,
    inputs: Object.fromEntries(Object.entries(inputs).filter(([name]) => name !== shared.machineFeature)),
  }))
  const startAt = args.startAt ?? null
  if (startAt !== null && (!Number.isSafeInteger(startAt) || startAt <= 0)) invalid('开跑时间需要毫秒时间戳')
  return { title, ...pool, machineFeature, tasks, jobs, text, startAt }
}

function checkOrders(rows, args, data) {
  const active = rows.filter(row => row.tasks?.length && (row.machines?.length || row.status !== 'pending') && !terminal(row.status))
  const expected = list(args.expectedOrders, 64, true)
  const revisions = new Map(expected.map(item => [uuid(item?.id), item.revision]))
  if (active.length !== expected.length || active.some(row => revisions.get(row.id) !== row.revision)) conflict()
  const others = active.filter(row => row.id !== args.id)
  if (others.reduce((count, row) => count + row.tasks.length, data.tasks.length) > 64) throw fail('invalid-state', '本轮夜航最多 64 项任务，请先减少任务')
}

// Team HTTP serializes this domain together with settings. The team uses
// self-declared names; runner is an OS handle, not a team account or credential.
export async function submissionsDomain({ dir, now = Date.now }) {
  const settings = await settingsDomain({ dir })
  const file = path.join(dir, 'nightly-submissions.json')
  let rows = []
  try {
    rows = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(rows) || new Set(rows.map(row => uuid(row.id))).size !== rows.length ||
        rows.some(row => !Number.isSafeInteger(row.revision) || row.revision < 1 || !Array.isArray(row.jobs))) {
      throw new Error('团队作业单数据格式错误')
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const historyFile = path.join(dir, 'nightly-history.json')
  let history = []
  try {
    history = JSON.parse(await readFile(historyFile, 'utf8'))
    if (!Array.isArray(history) || new Set(history.map(item => string(item.sessionId, 256, true))).size !== history.length) throw new Error('团队夜航历史格式错误')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  async function publishNight(night) {
    const id = string(night?.sessionId, 256, true)
    if (id !== night.sessionId || !Number.isFinite(night.at) || typeof night.stage !== 'string') invalid('夜航快照缺少时间或执行状态')
    if (night.plan) list(night.plan.tasks, 64, true)
    const prior = history.find(item => item.sessionId === id)
    if (isDeepStrictEqual(prior, night)) return { sessionId: id }
    if (['done', 'stopped'].includes(prior?.stage) && prior.stage !== night.stage) conflict()
    // Imported nights may predate the newest entry; insertion order isn't time order.
    const next = [night, ...history.filter(item => item !== prior)].sort((a, b) => b.at - a.at)
    await writeAtomic(historyFile, `${JSON.stringify(next)}\n`)
    history = next
    return { sessionId: id }
  }
  const visible = ({ owner, runner, released, claimedRevision, ...order }) => ({
    ...order, runner: order.batch ? runner : null, claimedBy: order.batch ? owner : null,
  })
  async function save(changes) {
    const next = new Map(rows.map(row => [row.id, row]))
    for (const row of changes) next.set(row.id, row)
    const updated = [...next.values()]
    await writeAtomic(file, `${JSON.stringify(updated)}\n`)
    rows = updated
  }
  function find(id) {
    uuid(id)
    const row = rows.find(item => item.id === id)
    if (!row) throw fail('not-found', '没有这张作业单')
    return row
  }
  const amend = (row, patch) => ({ ...row, ...patch, revision: row.revision + 1, updatedAt: now() })
  const expired = row => row.startAt != null && now() >= row.startAt + 2 * 60 * 60 * 1000
  return async (action, args, user) => {
    if (['list', 'submitOrder', 'update', 'claim'].includes(action)) {
      const missed = rows.filter(row => row.status === 'pending' && expired(row))
      if (missed.length) await save(missed.map(row => amend(row, { status: 'not-run', result: '超过开跑时间两小时，执行机未接手。' })))
    }
    if (action === 'list') return rows.map(visible)
    if (action === 'history') return history
    if (action === 'submit' || action === 'submitTasks') invalid('请升级插件，按作业单选择授权机器后重新提交')
    if (action === 'submitOrder') {
      const id = uuid(args.id)
      const { shared } = await settings('read', { kind: 'nightly' })
      const data = content(args, shared)
      const prior = rows.find(row => row.id === id)
      if (prior) {
        if (prior.submitter !== user || Object.keys(data).some(key => !isDeepStrictEqual(prior[key], data[key]))) conflict()
        return visible(prior)
      }
      if (expired(data)) conflict()
      checkOrders(rows, args, data)
      const at = now()
      const row = { id, ...data, revision: 1, submitter: user, status: 'pending', result: '', batch: null, createdAt: at, updatedAt: at }
      await save([row])
      return visible(row)
    }
    if (action === 'update' || action === 'retract') {
      const row = find(args.id)
      if (row.submitter !== user) throw fail('forbidden', '只能修改自己提交的作业单')
      const patch = action === 'update' ? content(args, (await settings('read', { kind: 'nightly' })).shared) : { status: 'retracted' }
      if (row.revision === args.revision + 1 && Object.keys(patch).every(key => isDeepStrictEqual(row[key], patch[key]))) return visible(row)
      if (row.status !== 'pending' || row.revision !== args.revision) conflict()
      if (action === 'update') {
        if (expired(patch)) conflict()
        checkOrders(rows, args, patch)
      }
      const next = amend(row, patch)
      await save([next])
      return visible(next)
    }
    if (!['claim', 'publish', 'publishNight'].includes(action)) invalid('未知团队作业单操作')
    const { runner } = args
    const { shared } = await settings('read', { kind: 'nightly' })
    if (!runner || runner !== shared?.runner) throw fail('forbidden', '仅指定执行机可安排团队作业单')
    if (action === 'publishNight') return publishNight(args.night)
    if (action === 'claim' && (args.confirmed !== true || args.orderPools !== true)) invalid('请升级执行机，仅接收团队成员已确认的任务')
    const batch = uuid(args.batch)
    const claimed = rows.filter(row => row.batch === batch || row.released === batch)
    if (claimed.some(row => row.owner !== user || row.runner !== runner)) throw fail('forbidden', '请使用领取时的团队身份和执行机')
    const requests = list(action === 'claim' ? args.orders : args.updates, 500)
    if (new Set(requests.map(item => uuid(item?.id))).size !== requests.length) invalid('同一批请求不能重复指定作业单')
    const changes = requests.map(item => {
      const row = find(item.id)
      if (action === 'claim') {
        if (!row.tasks?.length || !row.machines?.length) invalid('旧作业单缺少任务或独立授权，请撤回后重新规划')
        if (row.batch === batch && row.claimedRevision === item.revision) return row
        if (row.status !== 'pending' || row.revision !== item.revision || row.released === batch) conflict()
        return amend(row, { batch, owner: user, runner, claimedRevision: row.revision, released: null, status: 'planning', result: '' })
      }
      const status = item.status
      const result = string(item.result ?? '', 64_000)
      if (!['pending', 'planning', 'scheduled', 'running', 'done', 'not-run'].includes(status)) invalid('未知作业单状态')
      if (row.released === batch && status === 'pending') return row
      if (row.batch !== batch) conflict()
      if (status === row.status && result === row.result) return row
      if (terminal(row.status) || (row.status === 'running' && !terminal(status) && status !== 'running')) conflict()
      return amend(row, { status, result, ...(status === 'pending' ? { released: batch, batch: null } : {}) })
    })
    const dirty = changes.filter(row => !rows.includes(row))
    if (dirty.length) await save(dirty)
    return changes.map(visible)
  }
}
