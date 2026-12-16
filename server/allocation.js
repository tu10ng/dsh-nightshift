import { fail } from '../lib/model.js'

const DAY = 86_400_000
const SHANGHAI = 8 * 3_600_000
const iso = time => new Date(time).toISOString()
const fields = new Set(['id', 'source', 'machines', 'groups', 'kind', 'teams', 'tags', 'note', 'start', 'end', 'days', 'from', 'to'])
const assignments = ['base', 'schedule', 'transfer', 'share']
const kinds = [...assignments, 'pause', 'tag', 'note']
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const validName = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value

function check(ok, message) {
  if (!ok) throw fail('invalid-request', message)
}

function instant(value, label) {
  const pattern = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/
  check(typeof value === 'string' && pattern.test(value) && Number.isFinite(Date.parse(value)) &&
    iso(Date.parse(value.slice(0, 10))).startsWith(value.slice(0, 10)), `${label} 须为带时区的有效 ISO 时间`)
  return Date.parse(value)
}

// Validation covers the shared document, never whether a user can operate a machine.
export function validateRules({ text, teams, groups, rules }) {
  check(typeof text === 'string' && Array.isArray(rules) && rules.length <= 1000, '规则须提供原文及最多 1000 项解析结果')
  const teamNames = new Set(teams.map(team => team.name))
  const groupNames = new Set(groups.map(group => group.name))
  const ids = new Set()
  for (const [i, rule] of rules.entries()) {
    check(validName(rule?.id) && !ids.has(rule.id), `第 ${i + 1} 条规则 ID 无效或重复`)
    ids.add(rule.id)
    const label = `规则 ${rule.id}`
    for (const key of Object.keys(rule)) check(fields.has(key), `${label} 未知字段 ${key}`)
    check(kinds.includes(rule.kind), `${label} 类型无效`)
    check(typeof rule.source === 'string' && rule.source.trim() && text.includes(rule.source), `${label} source 须逐字引用规则原文`)
    check(typeof rule.note === 'string', `${label} note 须为字符串`)
    for (const key of ['machines', 'groups', 'teams', 'tags']) {
      const list = rule[key]
      check(Array.isArray(list) && list.every(validName) && new Set(list).size === list.length, `${label} ${key} 须为不重复的名称数组`)
    }
    for (const group of rule.groups) check(groupNames.has(group), `${label} 找不到环境组 ${group}`)
    for (const team of rule.teams) check(teamNames.has(team), `${label} 找不到团队 ${team}`)
    if (assignments.includes(rule.kind)) check(rule.teams.length, `${label} 缺少分配团队`)
    if (rule.kind === 'tag') check(rule.tags.length, `${label} 缺少推荐标签`)
    const start = rule.start === undefined ? -Infinity : instant(rule.start, `${label} start`)
    const end = rule.end === undefined ? Infinity : instant(rule.end, `${label} end`)
    check(start < end, `${label} 结束时间须晚于开始时间`)
    const { days, from, to } = rule
    if (days !== undefined) {
      check(Array.isArray(days) && days.length && days.every(day => Number.isInteger(day) && day >= 1 && day <= 7) &&
        new Set(days).size === days.length, `${label} days 须为不重复的星期数字 1–7`)
    }
    if (from !== undefined || to !== undefined) {
      check(typeof from === 'string' && typeof to === 'string' && clock.test(from) && (clock.test(to) || to === '24:00') &&
        from !== to, `${label} 时段须成对填写不同的 HH:mm，全天请省略 from 和 to`)
    }
    if (rule.kind === 'schedule') check(days || from, `${label} 分时规则缺少星期或时段`)
  }
}

function clockOffset(value) {
  const [hours, minutes] = value.split(':').map(Number)
  return (hours * 60 + minutes) * 60_000
}

// Expand only intersecting Shanghai calendar days, including yesterday's overnight shift.
function intervals(rule, at, until) {
  const start = rule.start ? Math.max(at, Date.parse(rule.start)) : at
  const end = rule.end ? Math.min(until, Date.parse(rule.end)) : until
  if (end <= start) return []
  if (!rule.days && !rule.from) return [[start, end]]
  const from = rule.from ? clockOffset(rule.from) : 0
  let to = rule.to ? clockOffset(rule.to) : DAY
  if (to < from) to += DAY
  const result = []
  const first = Math.floor((start + SHANGHAI) / DAY) * DAY - SHANGHAI
  for (let day = first - DAY; day < end; day += DAY) {
    const weekday = new Date(day + SHANGHAI).getUTCDay() || 7
    if (rule.days && !rule.days.includes(weekday)) continue
    const left = Math.max(day + from, start)
    const right = Math.min(day + to, end)
    if (left < right) result.push([left, right])
  }
  return result
}

// Keep counts: overlapping identical allocations are compatible, not conflicts.
function change(counts, key, delta) {
  const count = (counts.get(key) || 0) + delta
  if (count) counts.set(key, count)
  else counts.delete(key)
}

function allocation({ pause, transfer, share, schedule, base }) {
  const layer = transfer.size ? transfer : schedule.size ? schedule : base
  if (pause.size) return { state: transfer.size || share.size ? 'conflict' : 'paused', teams: [] }
  if (layer.size > 1) return { state: 'conflict', teams: [] }
  const teams = new Set(share.keys())
  if (layer.size) for (const team of JSON.parse(layer.keys().next().value)) teams.add(team)
  return { state: teams.size ? 'assigned' : 'unassigned', teams: [...teams].sort() }
}

function project(entries, at, until) {
  const events = new Map([[at, []]])
  const rules = []
  const tags = new Set()
  const layers = { base: new Map(), schedule: new Map(), transfer: new Map(), share: new Map(), pause: new Map() }
  for (const { rule, ranges, key } of entries) {
    if (ranges[0][0] === at) {
      rules.push(rule.id)
      for (const tag of rule.tags) tags.add(tag)
    }
    const layer = layers[rule.kind]
    if (!layer) continue
    for (const [start, end] of ranges) {
      for (const time of [start, end]) {
        if (time === until) continue
        if (!events.has(time)) events.set(time, [])
        events.get(time).push({ layer, keys: rule.kind === 'share' ? rule.teams : [key], delta: time === start ? 1 : -1 })
      }
    }
  }
  // Sweep boundaries, not minutes. Apply coincident starts/ends as a single change.
  const windows = []
  for (const time of [...events.keys()].sort((a, b) => a - b)) {
    for (const { layer, keys, delta } of events.get(time)) for (const key of keys) change(layer, key, delta)
    const { state, teams } = allocation(layers)
    const last = windows.at(-1)
    if (last?.state === state && last.teams.length === teams.length && teams.every((team, i) => last.teams[i] === team)) continue
    if (last) last.end = iso(time)
    windows.push({ start: iso(time), end: iso(until), state, teams })
  }
  return { state: windows[0].state, teams: windows[0].teams, tags: [...tags], rules, windows }
}

export function projectEnvironment(document, machineNames, at, until) {
  const start = at === undefined ? Date.now() : instant(at, 'at')
  const end = until === undefined ? start + DAY : instant(until, 'until')
  check(end > start && end - start <= 7 * DAY, '查询结束时间须晚于起点且范围不超过 7 天')
  const groups = new Map(document.groups.map(group => [group.name, group.machines]))
  const machines = new Map(machineNames.map(machine => [machine, []]))
  for (const rule of document.rules) {
    const ranges = intervals(rule, start, end)
    if (!ranges.length) continue
    const entry = { rule, ranges, key: JSON.stringify([...rule.teams].sort()) }
    const targets = rule.groups.length || rule.machines.length
      ? new Set([...rule.machines, ...rule.groups.flatMap(group => groups.get(group))])
      : machines.keys()
    for (const machine of targets) machines.get(machine)?.push(entry)
  }
  const views = [...machines].map(([machine, entries]) => ({ machine, ...project(entries, start, end) }))
  return { ...document, at: iso(start), until: iso(end), views }
}
