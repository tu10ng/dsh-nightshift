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
  if (!['manual', 'router', 'task'].includes(source)) throw fail('invalid-request', '登记来源无效')
  const purpose = input.purpose === undefined || input.purpose === '' ? '' : text(input.purpose, '用途', 500)
  const result = { user: text(user, '使用者'), resources, source, purpose }
  for (const key of ['sessionId', 'planId', 'taskId', 'jobId']) {
    if (input[key] !== undefined) result[key] = text(input[key], key)
  }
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

// The HTTP domain serializes writes. A release moves a row to the front in the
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

  async function claim(args, user) {
    const next = details(args, user)
    const confirmed = args.confirmIds ?? []
    if (!Array.isArray(confirmed) || confirmed.some(id => typeof id !== 'string' || !id.trim())) {
      throw fail('invalid-request', 'confirmIds 须为登记 ID 数组')
    }
    let replacing
    if (args.replaceId !== undefined) {
      if (next.source !== 'task' || !next.sessionId || args.previousCardsCleaned !== true || confirmed.length) {
        throw fail('invalid-request', '换卡前须确认旧卡已清理，不支持共用登记')
      }
      const id = text(args.replaceId, '原登记 ID')
      replacing = current.find(row => row.id === id && row.source === 'task' && row.user === next.user &&
        row.sessionId === next.sessionId && row.planId === next.planId && row.taskId === next.taskId)
      if (!replacing) throw fail('conflict', '原登记已变更，请核对当前使用登记')
      if (next.resources.length !== replacing.resources.length || next.resources.some(resource => {
        const prior = replacing.resources.find(item => item.machine === resource.machine)
        return !prior || prior.cards?.length !== resource.cards?.length || prior.role !== resource.role
      })) throw fail('invalid-request', '换卡不能改变机器、角色或卡数')
    } else if (next.source === 'task') {
      const previous = current.find(row => row.source === 'task' && row.user === next.user &&
        row.planId === next.planId && row.taskId === next.taskId)
      if (previous) {
        if (!sameResources(previous.resources, next.resources)) throw fail('conflict', '该任务已登记不同资源，请先释放原登记')
        return { claim: previous, reused: true }
      }
    }
    const conflicts = current.filter(row => row !== replacing && overlaps(row.resources, next.resources))
    const ids = new Set(confirmed)
    if (conflicts.some(row => !ids.has(row.id))) return { conflicts }
    const row = { id: randomUUID(), ...next, startedAt: new Date().toISOString() }
    // Never free old cards before checking the entire new allocation.
    await save(replacing
      ? [row, { ...replacing, endedAt: row.startedAt }, ...rows.filter(item => item !== replacing)]
      : [row, ...rows])
    return next.source === 'task' ? { claim: row, reused: false } : { claim: row }
  }

  async function release(args, user) {
    const id = text(args?.id, '登记 ID')
    const previous = rows.find(row => row.id === id)
    if (!previous) throw fail('not-found', '未找到该使用登记')
    if (previous.user !== user) throw fail('forbidden', '只能释放自己的使用登记')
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

  return { active: () => current, claim, release, history }
}
