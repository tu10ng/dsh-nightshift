import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { writeAtomic } from './atomic.js'
import { fail } from './model.js'
import { settingsDomain } from './team-settings.js'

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

// The submitting and planning hosts resolve definitions against their current
// ledgers. Keep the wire representation canonical, including repeated job ids.
function content(args) {
  const text = string(args.text ?? '', 10_000)
  const jobs = list(args.jobs ?? [], 64, true).map(item => {
    if (typeof item?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,60}$/.test(item.id)) invalid('作业单里有无效作业')
    const given = item.inputs ?? {}
    if (typeof given !== 'object' || Array.isArray(given)) invalid('作业输入必须是键值对')
    const inputs = Object.fromEntries(Object.entries(given).map(([name, value]) => [string(name, 100, true), string(value, 300)]))
    const scope = item.scope == null ? null : list(item.scope, 100).map(entry => ({
      goal: string(entry?.goal, 200, true),
      rows: entry.rows == null ? null : list(entry.rows, 200).map(row => string(row, 4000, true)),
    }))
    return { id: item.id, name: string(item.name ?? '', 2000), inputs, scope }
  })
  if (!text && !jobs.length) invalid('请描述需求或添加作业')
  if (Buffer.byteLength(JSON.stringify(jobs)) > 512 * 1024) invalid('作业单过大，请缩小测试范围')
  return { jobs, text }
}

// Team HTTP serializes this domain together with settings. The team uses
// self-declared names; runner is an OS handle, not a team account or credential.
export async function submissionsDomain({ dir }) {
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
  const amend = (row, patch) => ({ ...row, ...patch, revision: row.revision + 1, updatedAt: Date.now() })
  return async (action, args, user) => {
    if (action === 'list') return rows.map(visible)
    if (action === 'submit') {
      const id = uuid(args.id)
      const data = content(args)
      const prior = rows.find(row => row.id === id)
      if (prior) {
        if (prior.submitter !== user || prior.text !== data.text || !isDeepStrictEqual(prior.jobs, data.jobs)) conflict()
        return visible(prior)
      }
      if (rows.filter(row => !terminal(row.status)).length >= 500) throw fail('invalid-state', '待处理的作业单已满')
      const now = Date.now()
      const row = { id, ...data, revision: 1, submitter: user, status: 'pending', result: '', batch: null, createdAt: now, updatedAt: now }
      await save([row])
      return visible(row)
    }
    if (action === 'update' || action === 'retract') {
      const row = find(args.id)
      if (row.submitter !== user) throw fail('forbidden', '只能修改自己提交的作业单')
      const patch = action === 'update' ? content(args) : { status: 'retracted' }
      if (row.revision === args.revision + 1 && Object.keys(patch).every(key => isDeepStrictEqual(row[key], patch[key]))) return visible(row)
      if (row.status !== 'pending' || row.revision !== args.revision) conflict()
      const next = amend(row, patch)
      await save([next])
      return visible(next)
    }
    if (action !== 'claim' && action !== 'publish') invalid('未知团队作业单操作')
    const { runner } = args
    const batch = uuid(args.batch)
    const { shared } = await settings('read', { kind: 'nightly' })
    if (!runner || runner !== shared?.runner) throw fail('forbidden', '仅指定执行机可安排团队作业单')
    const claimed = rows.filter(row => row.batch === batch || row.released === batch)
    if (claimed.some(row => row.owner !== user || row.runner !== runner)) throw fail('forbidden', '请使用领取时的团队身份和执行机')
    const requests = list(action === 'claim' ? args.orders : args.updates, 500)
    if (new Set(requests.map(item => uuid(item?.id))).size !== requests.length) invalid('同一批请求不能重复指定作业单')
    const changes = requests.map(item => {
      const row = find(item.id)
      if (action === 'claim') {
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
