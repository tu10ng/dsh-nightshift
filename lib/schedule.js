import { machineTokens, taskCardCounts } from './machine-resources.js'
import { combinedPool, taskPool } from './order-resources.js'

/**
 * 排班 is an optimistic suggestion for the Router and the page's timeline.
 * It never determines whether a task may be dispatched.
 *
 * The tasks come in the night's order (作业单, the plan's order) and are placed
 * one by one, each at the earliest time its machines are free for as long as it
 * takes, so a later one fills a gap an earlier one left (two machines, a task
 * on one, then one taking both: a third on one machine runs beside the first,
 * if it ends before the second needs both). What a task holds of a machine
 * is the Router's to say: some cards (a count; which ones it names at
 * dispatch), else the entire authorized set. Tasks taking cards run side by
 * side if each can fit within its own order's labels at each instant; one
 * taking a machine whole runs alone on it. A task takes its
 * usual time (`typicalMinutes`), else its limit. Started tasks stand
 * where they ran; one still running holds its machines at least a minute past
 * now, so nothing is placed on them before it ends. A task whose job takes the
 * machine input and names none isn't placed (`unplaced`); a task without
 * machines holds nothing. Skipped tasks never started take no time.
 *
 * `tasks`: `{ id, title, job, inputs, cards, dependsOn, typicalMinutes,
 * limitMinutes, needsMachine }`; `states`: by id `{ status, startedAt, endedAt, cards }`,
 * null before the run; placing starts at `now` while it runs, else at `origin`.
 */
export function scheduleOf(tasks, { night, states = null, origin, now = Date.now() }) {
  // A page's now may lag a little; it is no earlier than the last dispatch.
  const base = states ? Math.max(now, ...Object.values(states).map(state => (begun(state) ? state.startedAt : 0))) : origin
  // Physical totals are estimates shared by machine, never grants of card labels.
  // If orders disagree, use the smaller estimate for overlap, not for dispatch.
  const totals = new Map()
  for (const task of tasks) {
    for (const [name, count] of Object.entries(task.totalCards ?? {})) {
      totals.set(name, Math.min(totals.get(name) ?? Infinity, count))
    }
  }
  const placed = []
  const byId = new Map()
  const place = (task, start, end, state) => {
    const bar = { task, start, end, use: useOf(task, night), state, measured: task.typicalMinutes !== null && task.typicalMinutes !== undefined }
    placed.push(bar)
    byId.set(task.id, bar)
  }
  const length = task => Math.max(task.typicalMinutes ?? task.limitMinutes ?? 10, 1) * MINUTE

  const started = tasks.filter(task => begun(states?.[task.id])).sort((a, b) => states[a.id].startedAt - states[b.id].startedAt)
  for (const task of started) {
    const state = states[task.id]
    place(task, state.startedAt, state.status === 'running' ? Math.max(state.startedAt + length(task), now + MINUTE) : state.endedAt ?? state.startedAt + length(task), state)
  }
  const waiting = tasks.filter(task => !begun(states?.[task.id]) && !['skipped', 'cancelled'].includes(states?.[task.id]?.status))
  // In order, but a task after what it depends on (a dependency may be saved after it).
  const left = waiting.filter(task => !task.needsMachine || machineTokens(task.inputs?.[taskPool(task, night).machineFeature]).length > 0)
  const known = new Set(left.map(task => task.id))
  while (left.length > 0) {
    const index = Math.max(0, left.findIndex(task => task.dependsOn.every(id => !known.has(id) || byId.has(id))))
    const [task] = left.splice(index, 1)
    const use = useOf(task, night)
    const lower = Math.max(base, ...task.dependsOn.map(id => byId.get(id)?.end ?? 0))
    const sharing = placed.filter(bar => shares(use, bar.use))
    const span = length(task)
    // The last end time always fits unless a draft exceeds a revised card limit.
    const starts = new Set([lower, ...sharing.map(bar => bar.end).filter(at => at > lower)])
    const start = [...starts].sort((a, b) => a - b)
      .find(at => Object.keys(use).every(name => fits(sharing, name, at, at + span, use[name], task, night, totals.get(name))))
    if (start !== undefined) place(task, start, start + span, states?.[task.id] ?? null)
  }

  const unplaced = waiting.filter(task => !byId.has(task.id))
  const bars = tasks.map(task => byId.get(task.id)).filter(Boolean)
  const to = Math.max(base, ...bars.map(bar => bar.end))
  const lanes = lanesOf(bars, combinedPool(night, tasks))
  for (const bar of bars) bar.lanes = lanes.filter(lane => covers(bar.use, lane)).map(lane => lane.name)
  for (const lane of lanes) {
    lane.bars = bars.filter(bar => bar.lanes.includes(lane.name) && bar.end > base).sort((a, b) => a.start - b.start)
    lane.totalCards = totals.get(lane.machine) ?? null
    lane.gaps = lane.machine === null ? [] : freeOf(lane, base, to)
  }
  return { bars, unplaced, lanes, from: Math.min(base, ...bars.map(bar => bar.start)), to, base }
}

const MINUTE = 60_000

/** A task dispatched (a Worker that failed to start leaves it pending). */
const begun = state => Boolean(state?.startedAt) && state.status !== 'pending'

/** The machines a task holds: how many cards on each, null for one taken whole. */
function useOf(task, night) {
  const pool = taskPool(task, night)
  const counts = taskCardCounts(task, pool)
  return Object.fromEntries(machineTokens(task.inputs?.[pool.machineFeature]).map(name => [name, Object.hasOwn(counts, name) ? counts[name] : null]))
}

// Whole-machine authorization sets no numeric card limit. The Router checks the site.
const authorizedCards = (night, name) => Array.isArray(night.machineCards?.[name]) ? night.machineCards[name] : null

const shares = (a, b) => Object.keys(a).some(name => Object.hasOwn(b, name))

/** How many cards of a machine the bars hold at a moment. */
const heldAt = (bars, name, at) => bars.reduce((sum, bar) => sum + (Object.hasOwn(bar.use, name) && bar.start <= at && bar.end > at ? bar.use[name] ?? Infinity : 0), 0)

// A total count is not enough: two orders may both require the same subset
// of a machine's cards. Test whether a distinct label exists for every slot.
// This matching is local to the estimate; it never allocates cards for dispatch.
function compatible(demands) {
  // A single pool (including ordinary jobs) only needs a capacity check.
  const required = demands.reduce((sum, demand) => sum + demand.count, 0)
  const first = demands[0].labels
  if (demands.every(({ labels }) => labels === first || (labels.length === first.length && labels.every((label, i) => label === first[i])))) return required <= first.length
  if (required > new Set(demands.flatMap(demand => demand.labels)).size) return false
  const owner = new Map()
  function match(demand, seen) {
    if (seen.has(demand)) return false
    seen.add(demand)
    const free = demand.labels.find(label => !owner.has(label))
    if (free !== undefined) {
      owner.set(free, demand)
      return true
    }
    for (const label of demand.labels) {
      if (match(owner.get(label), seen)) {
        owner.set(label, demand)
        return true
      }
    }
    return false
  }
  for (const demand of demands) {
    for (let i = 0; i < demand.count; i++) if (!match(demand, new Set())) return false
  }
  return true
}

/** Check at the start and every later increase in simultaneous demand. */
function fits(bars, name, from, to, amount, task, night, total) {
  const there = bars.filter(bar => Object.hasOwn(bar.use, name) && bar.start < to && bar.end > from)
  if (amount === null) return there.length === 0
  if (there.some(bar => bar.use[name] === null)) return false
  const labels = authorizedCards(taskPool(task, night), name)
  if (labels && amount > labels.length) return false
  // Explicit pools can prove parallelism by label even without a physical total.
  // An unrestricted pool cannot, regardless of which task was placed first.
  if (total === undefined && there.length && (!labels || there.some(bar => !authorizedCards(taskPool(bar.task, night), name)))) return false
  const points = new Set([from, ...there.filter(bar => bar.start > from).map(bar => bar.start)])
  for (const at of points) {
    const held = heldAt(there, name, at)
    if (held && total !== undefined && held + amount > total) return false
    // Unrestricted counts can take any remaining slots. Match only fixed labels.
    const demands = labels ? [{ count: amount, labels }] : []
    for (const bar of there) {
      if (bar.start > at || bar.end <= at) continue
      const assigned = bar.state?.cards?.[name]
      const choices = begun(bar.state) && Array.isArray(assigned) ? assigned : authorizedCards(taskPool(bar.task, night), name)
      if (choices) demands.push({ count: bar.use[name], labels: choices })
    }
    if (demands.length && !compatible(demands)) return false
  }
  return true
}

/**
 * The timeline's rows: tonight's machines first, then any other a task names,
 * a row each (tasks side by side on one are stacked in it); tasks holding no
 * machine on a row of their own.
 */
function lanesOf(bars, night) {
  const names = [...new Set([...night.machines, ...bars.flatMap(bar => Object.keys(bar.use))])]
  const lanes = names.map(name => ({ name, machine: name, cards: authorizedCards(night, name) }))
  if (bars.some(bar => Object.keys(bar.use).length === 0)) lanes.push({ name: '（不占机器）', machine: null, cards: null })
  return lanes
}

function covers(use, lane) {
  return lane.machine === null ? Object.keys(use).length === 0 : Object.hasOwn(use, lane.machine)
}

/**
 * When a machine has room from `base` to `to`: each stretch of a minute or
 * more. Without labels or a total, report only completely idle stretches.
 */
function freeOf(lane, base, to) {
  const capacity = lane.cards ? Math.min(lane.cards.length, lane.totalCards ?? Infinity) : lane.totalCards
  const points = [...new Set([base, to, ...lane.bars.flatMap(bar => [bar.start, bar.end]).filter(at => at > base && at < to)])].sort((a, b) => a - b)
  const gaps = []
  for (const [index, from] of points.slice(0, -1).entries()) {
    const until = points[index + 1]
    const held = heldAt(lane.bars, lane.machine, from)
    const free = capacity === null ? (held === 0 ? 1 : 0) : capacity - held
    if (free <= 0) continue
    const cards = capacity === null ? null : free
    const last = gaps.at(-1)
    if (last && last.to === from && last.cards === cards) last.to = until
    else gaps.push({ from, to: until, cards })
  }
  return gaps.filter(gap => gap.to - gap.from >= MINUTE)
}

/** Pending tasks suggested for now, not a dispatch gate. */
export function dueNow(schedule, now = Date.now()) {
  return schedule.bars.filter(bar => !begun(bar.state) && bar.start <= now).map(bar => bar.task)
}

const two = value => String(value).padStart(2, '0')

/**
 * The schedule in words, for the Router: each machine's tasks in turn with
 * their times and the gaps between, the machines with nothing, the tasks not
 * placed, when all is done. Before the run times count from its start (0:40 is
 * forty minutes in); while it runs they are the clock's. `label` names a task.
 */
export function scheduleText(schedule, { running, label }) {
  const time = at => {
    if (running) { const date = new Date(at); return `${date.getFullYear()}-${two(date.getMonth()+1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}` }
    const minutes = Math.round((at - schedule.base) / MINUTE)
    return `${Math.floor(minutes / 60)}:${two(minutes % 60)}`
  }
  const span = (from, to) => `${time(from)}–${time(to)}`
  const lines = [running
    ? `排班建议（按作业单顺序，实际下发顺序由 Router 根据现场决定；预计钟点从 ${time(schedule.base)} 起；时长按以往实测，没测过的按时限）：`
    : '排班建议（按作业单顺序，实际下发顺序由 Router 根据现场决定；0:40 是开跑后 40 分钟；时长按以往实测，没测过的按时限）：']
  const multiOrder = schedule.bars.some(bar => bar.task.orderPool)
  if (multiOrder) lines.push('各行资源和空档是各单汇总，不扩大任何任务的授权。按各自作业单的范围选机和卡。')
  for (const lane of schedule.lanes) {
    const share = bar => {
      if (lane.machine === null) return ''
      const given = bar.state?.cards?.[lane.machine]
      if (Array.isArray(given)) return `用卡 ${given.join('、')} `
      return bar.use[lane.machine] === null ? (lane.cards ? '' : '整台 ') : `用 ${bar.use[lane.machine]} 张 `
    }
    const items = [
      ...lane.bars.map(bar => ({ at: bar.start, text: `${label(bar.task)} ${share(bar)}${span(bar.start, bar.end)}${bar.state?.status === 'running' ? '（执行中）' : bar.measured || bar.state?.startedAt ? '' : '（按时限）'}` })),
      ...lane.gaps.map(gap => ({ at: gap.from, text: `空${gap.cards === null ? '' : ` ${gap.cards} 张`} ${span(gap.from, gap.to)}（${Math.round((gap.to - gap.from) / MINUTE)} 分钟）` })),
    ].sort((a, b) => a.at - b.at)
    const head = lane.machine === null ? lane.name : `${lane.name}（${lane.cards ? `今晚 ${lane.cards.length} 张卡` : lane.totalCards ? `整台，共 ${lane.totalCards} 张卡` : '整台，总卡数未知，按独占估算'}）`
    lines.push(`- ${head}：${lane.bars.length ? items.map(item => item.text).join('，') : '未安排任务'}`)
  }
  if (schedule.unplaced.length) lines.push(`还没排班：${schedule.unplaced.map(label).join('、')}`)
  if (schedule.bars.length) lines.push(running ? `预计 ${time(schedule.to)} 全部跑完。` : `预计开跑后 ${time(schedule.to)} 全部跑完。`)
  return lines.join('\n')
}
