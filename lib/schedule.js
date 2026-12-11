import { machineTokens, taskMachineCards } from './machine-resources.js'

/**
 * 排班: when each task of a 夜航 runs on its machines, for the Router (its
 * schedule tool, what may be dispatched) and the page's timeline alike.
 *
 * The tasks come in the night's order (作业单, the plan's order) and are placed
 * one by one, each at the earliest time its machines are free for as long as it
 * takes, so a later one fills a gap an earlier one left (two machines, a task
 * on one, then one taking both: a third on one machine runs beside the first,
 * if it ends before the second needs both). Two tasks clash when they share a
 * machine, unless both hold only some of its cards and none in common. A task
 * takes its usual time (`typicalMinutes`), else its limit. Started tasks stand
 * where they ran; one still running holds its machines at least a minute past
 * now, so nothing is placed on them before it ends. A task whose job takes the
 * machine input and names none isn't placed (`unplaced`); a task without
 * machines holds nothing. Skipped tasks never started take no time.
 *
 * `tasks`: `{ id, title, job, inputs, machineCards, dependsOn, typicalMinutes,
 * limitMinutes, needsMachine }`; `states`: by id `{ status, startedAt, endedAt }`,
 * null before the run; placing starts at `now` while it runs, else at `origin`.
 */
export function scheduleOf(tasks, { night, states = null, origin, now = Date.now() }) {
  const base = states ? now : origin
  const placed = []
  const unplaced = []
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
    const lower = Math.max(base, ...task.dependsOn.map(id => byId.get(id)?.end ?? 0))
    const clashing = placed.filter(bar => clash(use, bar.use))
    const span = length(task)
    const start = [lower, ...clashing.map(bar => bar.end).filter(at => at > lower)].sort((a, b) => a - b)
      .find(at => clashing.every(bar => bar.end <= at || bar.start >= at + span))
    place(task, start, start + span, states?.[task.id] ?? null)
  }

  const bars = tasks.map(task => byId.get(task.id)).filter(Boolean)
  const to = Math.max(base, ...bars.map(bar => bar.end))
  const lanes = lanesOf(bars, night)
  for (const bar of bars) bar.lanes = lanes.filter(lane => covers(bar.use, lane)).map(lane => lane.name)
  for (const lane of lanes) {
    const mine = bars.filter(bar => bar.lanes.includes(lane.name) && bar.end > base).sort((a, b) => a.start - b.start)
    lane.bars = mine
    lane.gaps = []
    let at = base
    for (const bar of [...mine, { start: to, end: to }]) {
      if (bar.start - at >= MINUTE) lane.gaps.push({ from: at, to: bar.start })
      at = Math.max(at, bar.end)
    }
  }
  return { bars, unplaced, lanes, from: Math.min(base, ...bars.map(bar => bar.start)), to, base }
}

const MINUTE = 60_000

/** A task dispatched (a Worker that failed to start leaves it pending). */
const begun = state => Boolean(state?.startedAt) && state.status !== 'pending'

const cardLane = (machine, card) => `${machine} · 卡 ${card}`

/** The machines a task holds, each with its cards or null for the whole machine. */
function useOf(task, night) {
  const cards = taskMachineCards(task, night)
  return Object.fromEntries(machineTokens(task.inputs?.[night.machineFeature]).map(name => [name, Array.isArray(cards[name]) ? cards[name] : null]))
}

function clash(a, b) {
  return Object.entries(a).some(([name, cards]) => name in b && (cards === null || b[name] === null || cards.some(card => b[name].includes(card))))
}

/**
 * The timeline's rows: tonight's machines first, then any other a task names;
 * a machine split by cards (tonight's, or those its tasks take) a row per card,
 * else one row; tasks holding no machine on a row of their own.
 */
function lanesOf(bars, night) {
  const names = [...new Set([...night.machines, ...bars.flatMap(bar => Object.keys(bar.use))])]
  const lanes = names.flatMap(name => {
    const used = bars.flatMap(bar => bar.use[name] ?? [])
    const cards = Array.isArray(night.machineCards?.[name]) ? night.machineCards[name] : [...new Set(used)].sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
    return cards.length ? cards.map(card => ({ name: cardLane(name, card), machine: name, card })) : [{ name, machine: name, card: null }]
  })
  if (bars.some(bar => Object.keys(bar.use).length === 0)) lanes.push({ name: '（不占机器）', machine: null, card: null })
  return lanes
}

function covers(use, lane) {
  if (lane.machine === null) return Object.keys(use).length === 0
  if (!(lane.machine in use)) return false
  return lane.card === null || use[lane.machine] === null || use[lane.machine].includes(lane.card)
}

/** The tasks not started that the schedule puts at now: what may be dispatched (their dependencies aside). */
export function dueNow(schedule, now = Date.now()) {
  return schedule.bars.filter(bar => !begun(bar.state) && bar.start <= now).map(bar => bar.task)
}

/** What a task not started waits for on its machines: the placed tasks it clashes with that end after now and come before it. */
export function waitingOn(schedule, id, now = Date.now()) {
  const bar = schedule.bars.find(item => item.task.id === id)
  if (!bar) return []
  return schedule.bars.filter(other => other !== bar && other.end > now && other.start < bar.start && clash(bar.use, other.use))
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
    if (running) { const date = new Date(at); return `${two(date.getHours())}:${two(date.getMinutes())}` }
    const minutes = Math.round((at - schedule.base) / MINUTE)
    return `${Math.floor(minutes / 60)}:${two(minutes % 60)}`
  }
  const span = (from, to) => `${time(from)}–${time(to)}`
  const lines = [running
    ? `排班（按作业单的顺序；时间是预计的钟点，现在 ${time(schedule.base)}；时长按以往实测，没测过的按时限）：`
    : '排班（按作业单的顺序；时间从开跑算起，0:40 是开跑后 40 分钟；时长按以往实测，没测过的按时限）：']
  for (const lane of schedule.lanes) {
    const items = [
      ...lane.bars.map(bar => ({ at: bar.start, text: `${label(bar.task)} ${span(bar.start, bar.end)}${bar.state?.status === 'running' ? '（执行中）' : bar.measured || bar.state?.startedAt ? '' : '（按时限）'}` })),
      ...lane.gaps.map(gap => ({ at: gap.from, text: `空 ${span(gap.from, gap.to)}（${Math.round((gap.to - gap.from) / MINUTE)} 分钟）` })),
    ].sort((a, b) => a.at - b.at)
    lines.push(`- ${lane.name}：${lane.bars.length ? items.map(item => item.text).join('，') : '空着'}`)
  }
  if (schedule.unplaced.length) lines.push(`还没排班：${schedule.unplaced.map(label).join('、')}`)
  if (schedule.bars.length) lines.push(running ? `预计 ${time(schedule.to)} 全部跑完。` : `预计开跑后 ${time(schedule.to)} 全部跑完。`)
  return lines.join('\n')
}
