import { machineTokens, taskMachineCards } from '../lib/machine-resources.js'

export const cardLane = (machine, card) => `${machine} · 卡 ${card}`
const cardKey = (machine, card) => `${machine}\0${card}`

/**
 * When each job would run: disjoint cards on one machine can run together;
 * overlapping cards and a whole-machine task exclude one another. Actual work
 * is placed first regardless of array order; pending tasks follow a topological
 * pass (dependencies may be declared after their dependents in the plan).
 */
export function layout(tasks, run, night, origin, now) {
  const laneEnd = new Map()
  const wholeEnd = new Map()
  const cardEnd = new Map()
  const taskEnd = new Map()
  const taskById = new Map(tasks.map(task => [task.id, task]))
  const bars = Array(tasks.length)

  /** Place one task and register all the resources its end time blocks. */
  function place(task, index) {
    const machines = machineTokens(task.inputs?.[night.machineFeature])
    const cards = taskMachineCards(task, night)
    const assignments = machines.length
      ? machines.map(name => ({ name, cards: Array.isArray(cards[name]) ? cards[name] : null }))
      : [{ name: '（未指定）', cards: null }]
    const lanes = assignments.map(({ name, cards: selected }) => selected ? selected.map(card => cardLane(name, card)) : [name]).flat()
    const state = run?.tasks?.[task.id]
    const minutes = task.typicalMinutes ?? task.limitMinutes ?? 10
    const length = Math.max(minutes, 1) * 60_000
    let start
    let end
    if (state?.startedAt) {
      start = state.startedAt
      end = state.endedAt ?? Math.max(now, start + length)
    } else {
      const occupied = assignments.flatMap(({ name, cards: selected }) => {
        if (name === '（未指定）') return [laneEnd.get(name) ?? 0]
        if (selected) return [wholeEnd.get(name) ?? 0, ...selected.map(card => cardEnd.get(cardKey(name, card)) ?? 0)]
        return [wholeEnd.get(name) ?? 0, ...[...cardEnd].filter(([key]) => key.startsWith(`${name}\0`)).map(([, until]) => until)]
      })
      start = Math.max(run ? now : origin, ...occupied, ...task.dependsOn.map(id => taskEnd.get(id) ?? 0))
      end = start + length
    }
    for (const { name, cards: selected } of assignments) {
      if (name === '（未指定）') {
        laneEnd.set(name, Math.max(laneEnd.get(name) ?? 0, end))
      } else if (selected) {
        for (const card of selected) {
          cardEnd.set(cardKey(name, card), Math.max(cardEnd.get(cardKey(name, card)) ?? 0, end))
          laneEnd.set(cardLane(name, card), Math.max(laneEnd.get(cardLane(name, card)) ?? 0, end))
        }
      } else {
        wholeEnd.set(name, Math.max(wholeEnd.get(name) ?? 0, end))
        laneEnd.set(name, Math.max(laneEnd.get(name) ?? 0, end))
      }
    }
    taskEnd.set(task.id, end)
    bars[index] = { task, lanes, start, end, state, measured: task.typicalMinutes !== null }
  }

  // A running or finished task is a fact, not a plan-order hint. Register it
  // before any pending task so a task earlier in the array can't overlap it.
  const started = tasks.map((task, index) => ({ task, index, at: run?.tasks?.[task.id]?.startedAt ?? null }))
    .filter(item => item.at !== null)
    .sort((left, right) => left.at - right.at || left.index - right.index)
  for (const { task, index } of started) place(task, index)

  const running = new Set(started.map(item => item.index))
  const remaining = new Set(tasks.map((_, index) => index).filter(index => !running.has(index)))
  while (remaining.size > 0) {
    let progressed = false
    for (const index of remaining) {
      const task = tasks[index]
      const ready = task.dependsOn.every(id => !taskById.has(id) || taskEnd.has(id))
      if (!ready) continue
      place(task, index)
      remaining.delete(index)
      progressed = true
      break // Keep the plan's array order among tasks that are ready now.
    }
    if (!progressed) {
      // Valid plans can't reach this (cycles are rejected); keep an old or
      // partially malformed record displayable rather than looping forever.
      const index = remaining.values().next().value
      place(tasks[index], index)
      remaining.delete(index)
    }
  }

  const from = Math.min(origin, ...bars.map(bar => bar.start))
  // A plan gets at least half an hour of axis; a night that ran gets its own length.
  const ran = bars.every(bar => bar.state?.endedAt)
  const to = Math.max(from + (ran ? 2 : 30) * 60_000, ...bars.map(bar => bar.end))
  return { bars, from, to, lanes: [...laneEnd.keys()] }
}
