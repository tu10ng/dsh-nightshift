import { heldText, machineTokens, occupiedOf, taskCardCounts } from './machine-resources.js'

/**
 * 排班: when each task of a 夜航 runs on its machines, for the Router (its
 * schedule tool, what may be dispatched) and the page's timeline alike.
 *
 * The tasks come in the night's order (作业单, the plan's order) and are placed
 * one by one, each at the earliest time its machines are free for as long as it
 * takes, so a later one fills a gap an earlier one left (two machines, a task
 * on one, then one taking both: a third on one machine runs beside the first,
 * if it ends before the second needs both). What a task holds of a machine
 * is the Router's to say: some cards (a count; which ones it names at
 * dispatch), else the whole machine. Tasks taking cards run side by side, on a
 * machine tonight lists cards for as long as their counts add up to no more
 * than it has; one taking a machine whole runs alone on it. What others hold
 * (`night.occupied`, recorded by the Router as it finds it) is out of reach:
 * a machine listing cards has those fewer, one authorized whole can't be taken
 * whole with anything of it held, and a task that can't run at all on what is
 * left isn't placed (`stuck`, with why). A task takes its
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
  const placed = []
  const unplaced = []
  const stuck = []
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
  for (const task of waiting) if (task.needsMachine && machineTokens(task.inputs?.[night.machineFeature]).length === 0) unplaced.push(task)
  // In order, but a task after what it depends on (a dependency may be saved after it).
  const left = waiting.filter(task => !unplaced.includes(task))
  const known = new Set(left.map(task => task.id))
  while (left.length > 0) {
    const index = Math.max(0, left.findIndex(task => task.dependsOn.every(id => !known.has(id) || byId.has(id))))
    const [task] = left.splice(index, 1)
    const use = useOf(task, night)
    const why = Object.keys(use).map(name => outOfReach(name, use[name], night)).filter(Boolean)
    if (why.length > 0) {
      stuck.push({ task, why: why.join('；') })
      continue
    }
    const lower = Math.max(base, ...task.dependsOn.map(id => byId.get(id)?.end ?? 0))
    const sharing = placed.filter(bar => shares(use, bar.use))
    const span = length(task)
    // Past the last of them nothing is in the way, so some start fits (what is out of reach set aside above).
    const start = [lower, ...sharing.map(bar => bar.end).filter(at => at > lower)].sort((a, b) => a - b)
      .find(at => Object.keys(use).every(name => fits(sharing, name, at, at + span, use[name], night)))
    place(task, start, start + span, states?.[task.id] ?? null)
  }

  const bars = tasks.map(task => byId.get(task.id)).filter(Boolean)
  const to = Math.max(base, ...bars.map(bar => bar.end))
  const lanes = lanesOf(bars, night)
  for (const bar of bars) bar.lanes = lanes.filter(lane => covers(bar.use, lane)).map(lane => lane.name)
  for (const lane of lanes) {
    lane.bars = bars.filter(bar => bar.lanes.includes(lane.name) && bar.end > base).sort((a, b) => a.start - b.start)
    lane.gaps = lane.machine === null ? [] : freeOf(lane, base, to)
  }
  const overrun = night.deadlineAt ? bars.filter(bar => bar.end > night.deadlineAt && (!begun(bar.state) || bar.state.status === 'running')) : []
  return { deadlineAt: night.deadlineAt, overrun, bars, unplaced, stuck, lanes, from: Math.min(base, ...bars.map(bar => bar.start)), to, base }
}

const MINUTE = 60_000

/** A task dispatched (a Worker that failed to start leaves it pending). */
const begun = state => Boolean(state?.startedAt) && state.status !== 'pending'

/** The machines a task holds: how many cards on each, null for one taken whole. */
function useOf(task, night) {
  const counts = taskCardCounts(task, night)
  return Object.fromEntries(machineTokens(task.inputs?.[night.machineFeature]).map(name => [name, counts[name] ?? null]))
}

/**
 * What of a machine tonight's tasks may use: on one listing cards, how many
 * of them others don't hold (`capacity`; null on one authorized whole, no
 * bound but the whole); whether it may be taken whole (nothing of it held)
 * and by cards (not held whole).
 */
function roomOf(name, night) {
  const held = occupiedOf(night)[name] ?? null
  const pool = Array.isArray(night.machineCards?.[name]) ? night.machineCards[name] : null
  return {
    capacity: pool ? (held?.whole ? 0 : pool.filter(label => !held?.cards.includes(label)).length) : null,
    whole: !held,
    counted: !held?.whole,
    held,
  }
}

/** Why a task taking `amount` of a machine (a count, null for the whole) can't run on what others leave of it; null when it can. */
function outOfReach(name, amount, night) {
  const room = roomOf(name, night)
  if (!room.held && (room.capacity === null || amount === null || amount <= room.capacity)) return null
  const held = room.held ? `${heldText(room.held)}` : ''
  if (amount === null) return room.whole ? null : `${name} ${held}，整台用不了`
  if (!room.counted) return `${name} ${held}`
  if (room.capacity === null || amount <= room.capacity) return null
  return `${name} 要 ${amount} 张卡，今晚能用的只有 ${room.capacity} 张${held ? `（${held}）` : ''}`
}

const shares = (a, b) => Object.keys(a).some(name => name in b)

/** How many cards of a machine the bars hold at a moment. */
const heldAt = (bars, name, at) => bars.reduce((sum, bar) => sum + (name in bar.use && bar.start <= at && bar.end > at ? bar.use[name] ?? Infinity : 0), 0)

/**
 * Whether a task taking `amount` of a machine (a count, null for the whole)
 * fits from `from` to `to`: one taking it whole only with nothing else there,
 * cards beside cards up to tonight's on it. What is held changes only where
 * a bar starts.
 */
function fits(bars, name, from, to, amount, night) {
  const there = bars.filter(bar => name in bar.use && bar.start < to && bar.end > from)
  if (amount === null) return there.length === 0
  if (there.some(bar => bar.use[name] === null)) return false
  const { capacity } = roomOf(name, night)
  if (capacity === null) return true
  const points = [from, ...there.filter(bar => bar.start > from).map(bar => bar.start)]
  return points.every(at => heldAt(there, name, at) + amount <= capacity)
}

/**
 * The timeline's rows: tonight's machines first, then any other a task names,
 * a row each (tasks side by side on one are stacked in it); tasks holding no
 * machine on a row of their own.
 */
function lanesOf(bars, night) {
  const names = [...new Set([...night.machines, ...bars.flatMap(bar => Object.keys(bar.use))])]
  const lanes = names.map(name => ({ name, machine: name, cards: Array.isArray(night.machineCards?.[name]) ? night.machineCards[name] : null, ...roomOf(name, night) }))
  if (bars.some(bar => Object.keys(bar.use).length === 0)) lanes.push({ name: '（不占机器）', machine: null, cards: null })
  return lanes
}

function covers(use, lane) {
  return lane.machine === null ? Object.keys(use).length === 0 : lane.machine in use
}

/**
 * When a machine has room from `base` to `to`: each stretch of a minute or
 * more, with how many of tonight's cards are free on one that lists them; on
 * one authorized whole, the stretches nothing runs on it (`cards` null), none
 * while others hold any of it.
 */
function freeOf(lane, base, to) {
  const { capacity } = lane
  if (capacity === null && !lane.whole) return []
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

/** The tasks not started that the schedule puts at now: what may be dispatched (their dependencies aside). */
export function dueNow(schedule, now = Date.now()) {
  return schedule.bars.filter(bar => !begun(bar.state) && bar.start <= now).map(bar => bar.task)
}

/** What a task not started waits for on its machines: the placed tasks on them that end after now, by the time it starts. */
export function waitingOn(schedule, id, now = Date.now()) {
  const bar = schedule.bars.find(item => item.task.id === id)
  if (!bar) return []
  return schedule.bars.filter(other => other !== bar && other.end > now && other.start < bar.start && other.end <= bar.start && shares(bar.use, other.use))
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
    if (running || schedule.deadlineAt) { const date = new Date(at); return `${date.getFullYear()}-${two(date.getMonth()+1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}` }
    const minutes = Math.round((at - schedule.base) / MINUTE)
    return `${Math.floor(minutes / 60)}:${two(minutes % 60)}`
  }
  const span = (from, to) => `${time(from)}–${time(to)}`
  const lines = [running || schedule.deadlineAt
    ? `排班（按作业单的顺序；时间是预计的钟点，排班起点 ${time(schedule.base)}；时长按以往实测，没测过的按时限）：`
    : '排班（按作业单的顺序；时间从开跑算起，0:40 是开跑后 40 分钟；时长按以往实测，没测过的按时限）：']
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
    const held = lane.held ? `，${heldText(lane.held)}${lane.cards ? `，能用 ${lane.capacity} 张` : ''}` : ''
    const head = lane.machine === null ? lane.name : `${lane.name}（${lane.cards ? `今晚 ${lane.cards.length} 张卡` : '整台'}${held}）`
    lines.push(`- ${head}：${lane.bars.length ? items.map(item => item.text).join('，') : '空着'}`)
  }
  if (schedule.unplaced.length) lines.push(`还没排班：${schedule.unplaced.map(label).join('、')}`)
  if (schedule.stuck.length) lines.push(`排不下（别人占着的去掉以后不够用）：${schedule.stuck.map(item => `${label(item.task)}：${item.why}`).join('；')}`)
  if (schedule.deadlineAt) lines.push(`截止 ${time(schedule.deadlineAt)}。${schedule.overrun.length ? `预计跑不完：${schedule.overrun.map(bar => label(bar.task)).join('、')}。请按剩余时间重排并说明原因。` : ''}`)
  if (schedule.bars.length) lines.push(running || schedule.deadlineAt ? `预计 ${time(schedule.to)} 全部跑完。` : `预计开跑后 ${time(schedule.to)} 全部跑完。`)
  return lines.join('\n')
}
