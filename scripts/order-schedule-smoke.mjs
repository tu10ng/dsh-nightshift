import assert from 'node:assert/strict'
import { combinedPool, taskPool } from '../lib/order-resources.js'
import { dueNow, scheduleOf } from '../lib/schedule.js'

const minute = 60_000
const blank = { machineFeature: '机器', machines: [], machineCards: {} }
const pool = labels => ({ ...blank, machines: ['A'], machineCards: labels ? { A: labels } : {} })
const task = (id, labels, count, extra) => ({
  id, title: id, inputs: { 机器: 'A' }, needsMachine: true, orderPool: pool(labels),
  cards: count ? { A: count } : {}, dependsOn: [], limitMinutes: 10, ...extra,
})
const plan = (tasks, night = blank) => scheduleOf(tasks, { night, origin: 0, now: 0 })
const starts = result => result.bars.map(bar => bar.start / minute)
const left = task('left', ['0', '1'])
const right = task('right', ['2', '3'])
const overlap = task('overlap', ['1', '2'])
const whole = task('whole', null)
const together = plan([left, right, overlap, whole])
assert.deepEqual(starts(together), [0, 0, 10, 20])
assert.deepEqual(together.bars[0].use, { A: 2 })
assert.deepEqual(plan([left, right]).lanes[0].cards, ['0', '1', '2', '3'])
assert.deepEqual(combinedPool({ ...blank, orders: [left.orderPool, right.orderPool] }), pool(['0', '1', '2', '3']))
assert.deepEqual(combinedPool(blank, [left, whole]), pool(null))
assert.deepEqual(combinedPool(blank, [whole, left]), pool(null))
assert.equal(taskPool(left, blank), left.orderPool)
assert.equal(taskPool({}, blank), blank)

// The flexible task can leave 0 and 1 to the second order, not a greedy choice.
const flexible = task('flexible', ['0', '1', '2', '3'], 2)
assert.deepEqual(starts(plan([flexible, left])), [0, 0])
assert.deepEqual(flexible.cards, { A: 2 })
// Four cards exist overall, but the first three tasks compete for only two.
assert.deepEqual(starts(plan([task('x', ['0', '1'], 1), task('y', ['0', '1'], 1), task('z', ['0'], 1), right])), [0, 0, 10, 0])
assert.deepEqual(plan([task('large', ['0'], 2), right]).unplaced.map(item => item.id), ['large'])
// Actual card choices are binding, even if the running task had a larger pool.
const now = minute
const live = scheduleOf([flexible, left, right], { night: blank, now, origin: 0,
  states: { flexible: { startedAt: 1, status: 'running', cards: { A: ['0', '1'] } } } })
assert.deepEqual(dueNow(live, now).map(item => item.id), ['right'])
assert.equal(live.bars[1].start, live.bars[0].end)
// A PR task uses its own pool, not the union. A late dependency also blocks
// a task that fits now but would overlap a future reservation.
const pr = task('pr', null, undefined, { orderPool: undefined })
assert.deepEqual(starts(plan([pr, right, left], pool(['0', '1']))), [0, 0, 10])
const later = { ...left, dependsOn: ['right'] }
assert.deepEqual(starts(plan([right, later, task('long', ['0'], 1, { limitMinutes: 20 })])), [0, 10, 20])
assert.deepEqual(starts(plan([right, later, task('short', ['0'], 1)])), [0, 10, 0])
const otherFeature = { ...left, inputs: { 主机: 'A' }, orderPool: { ...left.orderPool, machineFeature: '主机' } }
assert.deepEqual(starts(plan([otherFeature, overlap])), [0, 10])
const one = task('one', null, 1)
const two = task('two', null, 2)
assert.deepEqual(starts(plan([one, two, whole])), [0, 10, 20])
assert.deepEqual(starts(plan([left, one])), [0, 10])
assert.deepEqual(starts(plan([one, left])), [0, 10])
const known = { ...one, totalCards: { A: 3 } }
assert.deepEqual(starts(plan([known, two, whole])), [0, 0, 10])
assert.deepEqual(starts(plan([left, known, right])), [0, 0, 10])
assert.deepEqual(starts(plan([known, { ...two, totalCards: { A: 2 } }])), [0, 10])
assert.deepEqual(plan([known]).lanes[0].gaps, [{ from: 0, to: 10 * minute, cards: 2 }])
const full = ['189', '234'].flatMap(name => [60, 40].map(limitMinutes => ({
  id: `${name}-${limitMinutes}`, inputs: { 机器: name }, dependsOn: [], limitMinutes,
  cards: { [name]: 8 }, totalCards: { [name]: 8 },
})))
assert.deepEqual(starts(plan(full)), [0, 60, 0, 60])
assert.deepEqual(starts(plan(full.map(({ totalCards, ...old }) => old))), [0, 60, 0, 60])
console.log('PASS: per-order card sets, overlap, matching, assigned cards, PR isolation, dependencies and whole machines')
