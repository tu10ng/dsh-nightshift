import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from '../lib/atomic.js'
import { fail } from '../lib/model.js'

function text(value, field, max = 256) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
    throw fail('invalid-request', `${field}须为 1–${max} 个字符的字符串`)
  }
  return value.trim()
}

function uniqueList(values, field, limit, parse) {
  if (!Array.isArray(values) || !values.length || values.length > limit) {
    throw fail('invalid-request', `${field}须有 1–${limit} 项`)
  }
  const list = values.map(parse)
  if (new Set(list.map(item => item.machine ?? item)).size !== list.length) {
    throw fail('invalid-request', `${field}不能重复`)
  }
  return list
}

// Machine and card names are stable labels, independent of the current snapshot or layout.
function details(input, user) {
  const resources = uniqueList(input?.resources, '机器', 100, resource => {
    const machine = text(resource?.machine, '机器名', 60)
    const result = { machine }
    if (resource.role !== undefined) result.role = text(resource.role, '机器角色', 40)
    if (resource.cards !== undefined) result.cards = uniqueList(resource.cards, '卡号', 64, value => text(value, '卡号', 20))
    return result
  })
  const { source } = input
  if (!['manual', 'service', 'router', 'task'].includes(source)) throw fail('invalid-request', '登记来源无效')
  const purpose = input.purpose === undefined || input.purpose === '' ? '' : text(input.purpose, '用途', 500)
  const result = { user: text(user, '使用者'), resources, source, purpose }
  for (const key of ['sessionId', 'planId', 'taskId', 'jobId']) {
    if (input[key] !== undefined) result[key] = text(input[key], key)
  }
  if (source === 'service' && (!purpose || resources.some(item => !item.cards))) throw fail('invalid-request', '请明确服务用途和实际使用的卡号')
  if (source === 'task' && (!result.planId || !result.taskId)) throw fail('invalid-request', '任务登记需要 planId 和 taskId')
  return result
}

function sameResources(left, right) {
  return left.length === right.length && left.every(({ machine, cards }) => {
    const other = right.find(item => item.machine === machine)
    return other && (cards ? cards.length === other.cards?.length && cards.every(card => other.cards.includes(card)) : !other.cards)
  })
}

function overlaps(left, right) {
  return left.some(a => right.some(b => a.machine === b.machine &&
    (!a.cards || !b.cards || a.cards.some(card => b.cards.includes(card)))))
}

function timestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error('使用登记时间无效')
  return value
}

async function load(file) {
  let data
  try {
    data = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  if (data?.version !== 1 || !Array.isArray(data.items)) throw new Error('使用登记文件格式错误或版本不兼容')
  const ids = new Set()
  return data.items.map(item => {
    const id = text(item?.id, '登记 ID')
    if (ids.has(id)) throw new Error('使用登记 ID 重复')
    ids.add(id)
    const row = { id, ...details(item, item.user), startedAt: timestamp(item.startedAt) }
    if (item.endedAt !== undefined) row.endedAt = timestamp(item.endedAt)
    return row
  })
}

// A release moves a row to the front in the
// same atomic write, keeping history in release order even for equal timestamps.
export async function createClaims({ dir }) {
  const file = path.join(dir, 'claims.json')
  let rows = await load(file)
  let current = rows.filter(row => !row.endedAt)
  async function save(next) {
    await writeAtomic(file, JSON.stringify({ version: 1, items: next }) + '\n')
    rows = next
    current = rows.filter(row => !row.endedAt)
  }

  // Legacy dispatch records are not evidence of who started a service.
  const legacy = current.filter(row => row.source === 'router' || row.source === 'task')
  if (legacy.length) {
    const endedAt = new Date().toISOString()
    await save([...legacy.map(row => ({ ...row, endedAt })), ...rows.filter(row => !legacy.includes(row))])
  }

  function select(resources, sample, predicate) {
    return resources.flatMap(resource => {
      const server = sample.servers.find(item => item.name === resource.machine)
      const known = !sample.stale && !sample.error && server && !server.stale && !server.error
      const cards = resource.cards.filter(label => predicate(known ? server.cards.find(card => card.label === label)?.free : undefined))
      return cards.length ? [{ ...resource, cards }] : []
    })
  }

  function visible(sample) {
    return current.flatMap(row => {
      if (row.source === 'manual') return [row]
      const resources = select(row.resources, sample, free => free === false)
      return resources.length ? [{ ...row, resources }] : []
    })
  }

  // Split off confirmed idle cards. Unknown cards stay hidden, not ended.
  async function observe(sample) {
    if (sample.stale) return
    const ended = [], remaining = new Map()
    for (const row of current) {
      if (row.source !== 'service') continue
      const idle = select(row.resources, sample, free => free === true)
      if (!idle.length) continue
      const resources = select(row.resources, sample, free => free !== true)
      remaining.set(row, resources.length ? [{ ...row, resources }] : [])
      ended.push({ ...row, id: resources.length ? randomUUID() : row.id, resources: idle, endedAt: sample.updatedAt })
    }
    if (ended.length) await save([...ended, ...rows.flatMap(row => remaining.get(row) ?? [row])])
  }

  async function claim(args, user, sample) {
    const next = details(args, user)
    if (next.source === 'service') {
      const busy = select(next.resources, sample, free => free === false)
      if (!sameResources(next.resources, busy)) throw fail('invalid-state', '采集尚未确认所列卡均有负载，未声明；不影响任务执行。')
      const existing = current.find(row => row.source === 'service' && row.user === user && row.sessionId === next.sessionId &&
        row.planId === next.planId && row.taskId === next.taskId && row.purpose === next.purpose && sameResources(row.resources, next.resources))
      if (existing) return { claim: existing }
    } else if (next.source === 'manual') {
      const confirmed = args.confirmIds ?? []
      if (!Array.isArray(confirmed) || confirmed.some(id => typeof id !== 'string' || !id.trim())) {
        throw fail('invalid-request', 'confirmIds 须为登记 ID 数组')
      }
      const conflicts = current.filter(row => row.source === 'manual' && overlaps(row.resources, next.resources))
      if (conflicts.some(row => !confirmed.includes(row.id))) return { conflicts }
    } else throw fail('invalid-request', '旧版自动登记已停用，请升级夜班插件')
    const row = { id: randomUUID(), ...next, startedAt: new Date().toISOString() }
    await save([row, ...rows])
    return { claim: row }
  }

  async function release(args, user) {
    const id = text(args?.id, '登记 ID')
    const previous = rows.find(row => row.id === id)
    if (!previous) throw fail('not-found', '未找到该使用登记')
    if (previous.user !== user) throw fail('forbidden', '只能释放自己的使用登记')
    if (args.serviceOnly && previous.source !== 'service') throw fail('forbidden', '只能撤回自动声明')
    if (previous.endedAt) return { claim: previous }
    const row = { ...previous, endedAt: new Date().toISOString() }
    await save([row, ...rows.filter(item => item !== previous)])
    return { claim: row }
  }

  function history({ machine, user, offset = 0 } = {}) {
    if (machine !== undefined) machine = text(machine, '机器名', 60)
    if (user !== undefined) user = text(user, '使用者')
    if (!Number.isSafeInteger(offset) || offset < 0) throw fail('invalid-request', 'offset 须为非负整数')
    const matches = rows.filter(row => row.endedAt && (!user || row.user === user) &&
      (!machine || row.resources.some(item => item.machine === machine)))
    return { items: matches.slice(offset, offset + 50), total: matches.length }
  }

  return { visible, observe, claim, release, history }
}
