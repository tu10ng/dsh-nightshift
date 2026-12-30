// Real loopback team server, routes, stores and service instances. Only the clock
// and the DSH host (Router prompts / Worker launches) are simulated.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createCapabilities } from '../lib/capabilities.js'
import { createNightly } from '../lib/nightly.js'
import { createPersonal } from '../lib/personal.js'
import { createRoutes } from '../lib/routes.js'
import { scheduleOf } from '../lib/schedule.js'
import { createService } from '../lib/service.js'
import { createStore } from '../lib/store.js'
import { createTeamClient } from '../lib/team-client.js'
import { createTeamKnowledge } from '../lib/team-knowledge.js'
import { createTeamLedger } from '../lib/team-ledger.js'
import { createTeamRuntime } from '../lib/team-runtime.js'
import { createTeamServer } from '../server/index.js'

const root = await mkdtemp(path.join(tmpdir(), 'nightshift-orders-'))
const logger = { info() {}, warn: console.warn }
const cleanup = []
const at = hour => +new Date(2026, 11, 24, hour)
const realNow = Date.now
let now = at(16)

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => new Promise(resolve => server.close(resolve)))
  return `http://127.0.0.1:${server.address().port}`
}

async function machine(url, user) {
  const dir = path.join(root, user)
  await mkdir(dir)
  const store = createStore({ dir, logger })
  await store.load()
  const client = await createTeamClient({ dir, logger })
  const personal = createPersonal({ file: path.join(dir, 'personal.json'), logger })
  await personal.load()
  const ledger = await createTeamLedger({ client, dir, logger, personal, legacy: [] })
  const knowledge = await createTeamKnowledge({ client, dir: path.join(dir, 'team-cache'), logger, personal })
  const me = { user, host: `test-${user}` }
  const prompts = [], workers = []
  let index = 0
  const host = {
    lifecycleAvailable: true,
    async createSession() { return `${user}-session-${++index}` },
    async prompt(id, text) { prompts.push({ id, text }) },
    async spawn(data) { workers.push(data) },
    interrupt: () => true, cancel() {}, async send() {},
  }
  const nightly = createNightly({ dir, logger, client, personal, ledger, me })
  await nightly.load()
  const capabilities = createCapabilities(store, {})
  const service = createService({ capabilities, store, ledger, knowledge, client, personal, nightly, host, me, logger, submitNight: nightly.submitNight })
  const team = await createTeamRuntime({ client, ledger, knowledge, store, service, nightly, logger })
  nightly.connect(service)
  cleanup.push(() => { service.close(); team.close() })
  const routes = createRoutes({ ctx: { connection: {} }, service, store, ledger, knowledge, client, team, personal, nightly, logger })
  const base = await listen(createServer((req, res) => routes.find(route => route.path === req.url.split('?')[0]).handler(req, res)))
  async function api(route, body, expectRejection = false) {
    const response = await fetch(`${base}/api/nightshift/${route}`, body ? { method: 'POST', body: JSON.stringify(body) } : {})
    const json = await response.json()
    if (expectRejection) {
      assert.ok([400, 409].includes(response.status), `${user} ${body.action}: expected rejection, got ${response.status} ${json.error ?? ''}`)
      assert.equal(json.ok, false)
      return
    }
    assert.equal(response.status, 200, `${user} ${route}: ${json.error}`)
    return json.data
  }
  const { connectionId } = await api('team', { action: 'configure', url, user })
  return { api, client, connectionId, ledger, nightly, service, prompts, workers }
}

const steps = [
  { id: 'observe', title: '收集证据', limitMinutes: 3 },
  { id: 'verify', title: '核实结果', limitMinutes: 2, dependsOn: ['observe'] },
]
const temporary = { id: 'check', title: '临时排查超时', originalPrompt: '排查启动超时', goal: '分析关联性', deliverables: ['时间线与证据'], limitMinutes: 5, steps }
const first = { title: '订单 API 多分支', machines: ['194'], machineCards: { 194: ['0'] } }
const second = { title: '启动超时', machines: ['194', '195'], machineCards: { 194: ['1'], 195: ['3'] } }

async function submit(member, order, entries = []) {
  const { api, service, connectionId } = member
  const requirement = entries.length ? '对比订单 API 两个分支，另查超时' : temporary.originalPrompt
  const { sessionId } = await api('rerun', { night: true, ...order, entries, requirement, connectionId })
  await service.startPlan(sessionId, { requirement, summary: order.title })
  const dependsOn = []
  for (const { id: job, inputs, scope } of entries) {
    const id = `test-${inputs.分支}`
    await service.saveTask(sessionId, { ...temporary, id, title: `订单 API ${inputs.分支}`, originalPrompt: requirement, job, inputs, scope })
    await service.schedule(sessionId, { task: id, machines: ['194'], cards: { 194: 1 } })
    dependsOn.push(id)
  }
  await service.saveTask(sessionId, { ...temporary, dependsOn })
  const placement = { task: temporary.id, machines: ['194'], cards: { 194: 1 } }
  await assert.rejects(service.schedule(sessionId, { ...placement, totalCards: { 195: 8 } }), /totalCards/)
  await service.schedule(sessionId, { ...placement, totalCards: { 194: 8 } })
  await service.planDone(sessionId, {})
  const state = () => api(`state?sessionId=${sessionId}`)
  const before = await state()
  assert.equal(before.stage, 'review')
  assert.ok(!(await api('nightly')).orders.some(row => row.title === order.title))
  await api('action', { action: 'confirm', sessionId, planId: before.plan.id })
  const after = await state()
  assert.equal(after.stage, 'submitted')
  assert.equal((await api('overview')).orderStages[sessionId], 'submitted')
  assert.equal(after.plan.tasks.length, entries.length + 1)
  assert.equal(after.can.start, false)
  await assert.rejects(service.begin(sessionId))
  assert.equal(member.workers.length, 0)
}

async function makeEntries(ledger) {
  const note = '隔离订单 API 验证'
  const common = { note, reason: note, when: [{ name: '服务', values: ['订单 API'] }] }
  await ledger.saveFeature({ ...common, name: '机器', input: '机器编号' })
  await ledger.saveFeature({ ...common, name: '分支', input: '待测分支' })
  await ledger.saveJob({ conditions: [{ name: '服务', value: '订单 API' }, { name: '机器', value: '单机' }, { name: '分支', value: '测试分支' }], note })
  for (const name of ['单元测试', '接口测试']) await ledger.saveGoal({ ...common, name, doc: note })
  const [job] = ledger.jobs()
  return ['main', 'feature'].map((branch, index) => ({ id: job.id, inputs: { 分支: branch }, scope: [{ goal: index ? '接口测试' : '单元测试' }] }))
}

function checkMixed(tasks, entries) {
  assert.equal(tasks.length, 3)
  for (const [index, entry] of entries.entries()) {
    const task = tasks[index]
    assert.equal(task.job.id, entry.id)
    assert.deepEqual(task.inputs, { ...entry.inputs, 机器: '194' })
    assert.deepEqual(task.scope, [{ ...entry.scope[0], rows: null }])
    assert.deepEqual(task.cards, { 194: 1 })
  }
  const last = tasks[2]
  assert.ok(!last.job)
  assert.equal(last.originalPrompt, temporary.originalPrompt)
  assert.deepEqual(last.dependsOn, tasks.slice(0, 2).map(task => task.id))
  assert.deepEqual(last.steps[1].dependsOn, ['observe'])
}

async function checkNightTime() {
  const dir = path.join(root, 'reschedule-team')
  await mkdir(dir)
  const url = await listen(await createTeamServer({ dir, logger }))
  const { api, nightly, prompts, service } = await machine(url, 'time-runner')
  const member = await machine(url, 'time-member')
  const settings = await api('nightly')
  await api('nightly', { shared: { runner: settings.me, expectedVersion: settings.sharedVersion,
    prepareAt: '', startAt: '22:00', deadlineAt: '23:00', machines: [] } })
  await submit(member, second)
  const { night } = await api('nightly', { action: 'prepare' })
  assert.equal(night.stage, 'ready')
  const edit = { action: 'reschedule', sessionId: night.sessionId, expectedStartAt: night.startAt,
    expectedDeadlineAt: night.deadlineAt, startAt: at(25), deadlineAt: at(30) }
  await api('nightly', { ...edit, deadlineAt: at(23) }, true)
  await api('nightly', { ...edit, startAt: now }, true)
  await api('nightly', { ...edit, sessionId: 'old' }, true)
  const saved = await api('nightly', edit)
  assert.deepEqual(saved.night.plan, night.plan)
  assert.equal(saved.shared.startAt, '22:00')
  assert.equal(saved.shared.deadlineAt, '23:00')
  assert.equal((await member.api('nightly')).sharedNights[0].startAt, at(25))
  await api('nightly', edit, true)
  now = at(22)
  await nightly.tick()
  assert.equal(prompts.length, 0)
  now = at(25)
  await nightly.tick()
  await nightly.tick()
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].text, /01:00.*nightshift_begin/)
  await api('nightly', { ...edit, expectedStartAt: at(25), expectedDeadlineAt: at(30), startAt: at(26) }, true)
  await service.begin(night.sessionId)
  assert.equal((await api('nightly')).night.stage, 'running')
  console.log('PASS: rescheduled a confirmed night across midnight, skipped the old start and ran once beyond the original deadline')
}

async function checkAnalysisClock() {
  const dir = path.join(root, 'clock-team')
  await mkdir(dir)
  const { api, ledger, nightly, service } = await machine(await listen(await createTeamServer({ dir, logger })), 'clock-runner')
  const [entry] = await makeEntries(ledger)
  const initial = await api('nightly')
  await api('nightly', { shared: { runner: initial.me, expectedVersion: initial.sharedVersion,
    prepareAt: '18:00', startAt: '22:00', deadlineAt: '08:00', machines: ['194'] } })
  now = at(18)
  await api('nightly', { action: 'pending', startAt: at(-2), deadlineAt: at(8) })
  const result = { summary: '接口改动', recommendations: [{ job: entry.id, why: '接口变更' }] }
  async function analyze() {
    await nightly.tick()
    const { analyzing } = await api('nightly')
    assert.ok(analyzing.auto)
    return analyzing.sessionId
  }
  const first = await analyze()
  await service.completeAnalysis(first, { error: '代码源不可用' })
  await nightly.tick()
  assert.equal((await api('nightly')).live, false)
  now = at(24 + 21) + 55 * 60000
  const second = await analyze()
  now = at(24 + 22) + 1000
  await service.completeAnalysis(second, result)
  const late = await api('nightly')
  assert.match(late.analysisError, /错过/)
  assert.equal(late.live, false)
  assert.equal(late.pending.jobs.length, 1)
  now = at(48 + 18)
  await api('nightly', { action: 'pending', startAt: at(24 + 22), deadlineAt: at(48 + 8) })
  await service.completeAnalysis(await analyze(), result)
  const prepared = await api('nightly')
  assert.equal(prepared.night.startAt, at(48 + 22))
  assert.equal(prepared.night.deadlineAt, at(72 + 8))
  assert.equal(prepared.night.added.length, 1)
  console.log('PASS: automatic regression keeps failed or late analysis out of planning and resets stale dates')
}

async function checkRouterPreparation() {
  const dir = path.join(root, 'router-team')
  await mkdir(dir)
  const url = await listen(await createTeamServer({ dir, logger }))
  const runner = await machine(url, 'router-runner')
  const { api, service, ledger, prompts, connectionId } = await machine(url, 'planner')
  const settings = await runner.api('nightly')
  await runner.api('nightly', { shared: {
    runner: settings.me, expectedVersion: settings.sharedVersion, prepareAt: '', startAt: '22:00', deadlineAt: '08:00',
    machines: [], machineCards: {}, machineFeature: '机器',
  } })
  const entries = await makeEntries(ledger)
  const orders = async () => (await runner.api('nightly')).orders
  const reject = body => api('action', body, true)
  for (const destination of ['local', 'night']) {
    const sessionId = `router-${destination}`
    const state = () => api(`state?sessionId=${sessionId}`)
    await service.enter(sessionId)
    await service.startPlan(sessionId, { requirement: '比较分支并排查启动超时', summary: first.title })
    const dependsOn = []
    for (const { id: job, inputs, scope } of entries) {
      const id = `test-${inputs.分支}`
      await service.saveTask(sessionId, { ...temporary, id, title: `订单 API ${inputs.分支}`, job, inputs: { ...inputs, 机器: '199' }, scope })
      dependsOn.push(id)
    }
    await service.saveTask(sessionId, { ...temporary, dependsOn })
    await service.planDone(sessionId, {})
    const before = await state()
    assert.equal(before.can.prepareNight, true)
    const planId = before.plan.id
    const count = prompts.length
    // A Router proposal is not permission to replace a task's machine or schedule it.
    await service.prepareNight(sessionId, second)
    const proposed = await state()
    assert.deepEqual(proposed.nightPreparation, { ...second, prepared: false })
    assert.deepEqual(proposed.plan, before.plan)
    const place = task => service.schedule(sessionId, { task, machines: ['194'], cards: { 194: 1 } })
    await assert.rejects(place(dependsOn[0]))
    const prepare = { action: 'prepare-night', sessionId, planId, connectionId, ...first }
    await reject({ ...prepare, planId: 'stale' })
    await reject({ ...prepare, connectionId: 'stale' })
    assert.equal(prompts.length, count)
    if (destination === 'night') {
      await api('action', { action: 'confirm', sessionId, planId, destination: 'local' })
      assert.equal((await state()).stage, 'ready')
      await api('action', { ...prepare, ...second })
      await assert.rejects(service.begin(sessionId))
      await place(dependsOn[0])
      await reject(prepare) // An old panel cannot overwrite the new authorization.
      prepare.orderId = (await state()).orderId
    }
    await api('action', prepare)
    const writing = await state()
    assert.equal(prompts.length, count + (destination === 'night' ? 2 : 1))
    assert.equal(prompts.at(-1).id, sessionId)
    assert.equal(writing.stage, 'writing')
    assert.deepEqual(writing.nightPreparation, { ...first, prepared: true })
    assert.ok(writing.orderId)
    assert.equal(writing.plan.id, planId)
    assert.deepEqual(writing.plan.tasks.map(task => task.id), [...dependsOn, temporary.id])
    for (const task of writing.plan.tasks) {
      assert.ok(!task.inputs?.机器)
      assert.equal(Object.keys(task.cards ?? {}).length, 0)
    }
    const confirm = { action: 'confirm', sessionId, planId, orderId: writing.orderId, destination }
    await assert.rejects(service.schedule(sessionId, { task: dependsOn[0], machines: ['195'], cards: { 195: 1 } }))
    for (const id of dependsOn) await place(id)
    await assert.rejects(service.planDone(sessionId, {})) // Temporary task still unplaced.
    await reject(confirm)
    await place(temporary.id)
    await service.planDone(sessionId, {})
    const review = await state()
    assert.equal(review.stage, 'review')
    checkMixed(review.plan.tasks, entries)
    await reject({ action: 'confirm', sessionId, planId }) // Old, ordinary Router panel.
    await reject({ ...confirm, destination: undefined })
    await reject({ ...confirm, orderId: 'stale' })
    assert.equal((await orders()).length, 0)
    await api('action', confirm)
    if (destination === 'local') {
      assert.equal((await state()).stage, 'ready')
      await reject({ ...confirm, destination: 'night' })
      await service.begin(sessionId)
      assert.equal((await state()).stage, 'running')
    } else {
      assert.equal((await state()).stage, 'submitted')
      await reject({ ...confirm, destination: 'local' })
      await assert.rejects(service.begin(sessionId))
    }
    assert.equal((await state()).can.prepareNight, false)
    await assert.rejects(service.prepareNight(sessionId, second))
    await reject(prepare)
    const submitted = await orders()
    assert.equal(submitted.length, destination === 'night' ? 1 : 0)
    if (submitted.length) {
      const [order] = submitted
      assert.equal(order.title, first.title)
      assert.deepEqual(order.machines, first.machines)
      assert.deepEqual(order.machineCards, first.machineCards)
      checkMixed(order.tasks, entries)
    }
  }
  console.log('PASS: ordinary Router proposal, user authorization, rescheduling, stale confirmations and exclusive local/night destinations')
}

try {
  Date.now = () => now
  const dir = path.join(root, 'team')
  await mkdir(dir)
  const url = await listen(await createTeamServer({ dir, logger }))
  const runner = await machine(url, 'runner')
  const alice = await machine(url, 'alice')
  const bob = await machine(url, 'bob')
  const settings = await runner.api('nightly')
  await runner.api('nightly', { shared: {
    runner: settings.me, expectedVersion: settings.sharedVersion, prepareAt: '', startAt: '22:00', deadlineAt: '08:00',
    machines: [], machineCards: {}, machineFeature: '机器',
  } })
  const entries = await makeEntries(alice.ledger)
  await submit(alice, first, entries)
  await submit(bob, second)
  const orders = (await runner.api('nightly')).orders
  assert.equal(orders.length, 2)
  for (const order of [first, second]) {
    const row = orders.find(item => item.title === order.title)
    assert.deepEqual(row.machines, order.machines)
    assert.deepEqual(row.machineCards, order.machineCards)
    if (order === first) checkMixed(row.tasks, entries)
  }
  // The team endpoint must not trust client-supplied task identity or a legacy runner.
  const [original] = orders
  const send = args => alice.client.call('submissions', 'submitOrder', { ...original, ...args }, alice.connectionId)
  assert.equal((await send({})).revision, 1)
  await assert.rejects(send({ title: '不同的单' }), /已变化/)
  await assert.rejects(send({ machines: [], machineCards: {} }), /授权/)
  await assert.rejects(send({ machines: ['195'], machineCards: {} }), /不在/)
  await assert.rejects(send({ tasks: [{ ...original.tasks[0], orderPool: second }] }), /授权/)
  await assert.rejects(bob.client.call('submissions', 'retract', { id: original.id, revision: 1 }, bob.connectionId), /自己/)
  await assert.rejects(runner.client.call('submissions', 'claim', { runner: settings.me, confirmed: true }, runner.connectionId), /升级/)
  const { nightly, prompts, workers, service } = runner
  await nightly.tick()
  assert.equal(prompts.length, 0)
  now = at(22)
  await nightly.tick()
  await nightly.tick()
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].text, /nightshift_begin/)
  const session = prompts[0].id
  const night = service.nightView(session)
  const tasks = night.plan.tasks
  assert.equal(tasks.length, 4)
  assert.equal(new Set(tasks.map(task => task.id)).size, 4)
  const mixed = tasks.filter(task => task.orderTitle === first.title)
  checkMixed(mixed, entries)
  const [base, change, extra] = mixed
  const parallel = tasks.find(task => task.orderTitle === second.title)
  assert.deepEqual(base.orderPool.machineCards, first.machineCards)
  assert.deepEqual(parallel.orderPool.machineCards, second.machineCards)
  assert.deepEqual(parallel.totalCards, { 194: 8 })
  const { bars } = scheduleOf(tasks, { night, origin: now })
  const bar = task => bars.find(item => item.task.id === task.id)
  assert.equal(bar(base).start, bar(parallel).start)
  assert.ok(bar(change).start >= bar(base).end)
  await service.begin(session)
  async function dispatch(task, card) {
    const count = workers.length
    await service.dispatch(session, task.id, { parent: { id: session }, cards: { 194: [card] } })
    assert.equal(workers.length, count + 1)
    return workers[count].childId
  }
  async function complete(task, worker) {
    await service.report(worker, { kind: 'done', summary: `完成 ${task.title}`, steps: steps.map(({ id }) => ({ stepId: id, status: 'done' })) })
    await service.accept(session, task.id)
  }
  await assert.rejects(dispatch(extra, '0'), /依赖/)
  await assert.rejects(dispatch(base, '1'), /授权/)
  await assert.rejects(dispatch(parallel, '0'), /授权/)
  await assert.rejects(service.schedule(session, { task: base.id, machines: ['195'], cards: { 195: 1 }, reason: '越权改机' }), /授权|未选|不可用/)
  const worker = await dispatch(base, '0')
  const otherWorker = await dispatch(parallel, '1')
  now += 60_000
  const late = { ...first, title: '开跑后追加' }
  await submit(bob, late)
  await nightly.tick()
  await nightly.tick()
  const next = service.nightView(session).plan.tasks
  assert.equal(next.length, 5)
  const appended = next.find(task => task.orderTitle === late.title)
  assert.deepEqual(appended.orderPool.machineCards, late.machineCards)
  await assert.rejects(dispatch(appended, '0'), /194 的卡 0 已分给/)
  await complete(parallel, otherWorker)
  await assert.rejects(dispatch(appended, '1'), /授权/)
  // Changing, replacing or resuming a Worker must not inherit another order's grant,
  // even after the other Worker has released that card.
  const outside = { parent: { id: session }, cards: { 194: ['1'] }, previousCardsCleaned: true }
  assert.match(service.workerStatus(worker), /194：只能使用卡 0/)
  assert.match(service.workerStatus(otherWorker), /194：只能使用卡 1/)
  await assert.rejects(service.dispatch(session, base.id, outside), /授权/)
  await assert.rejects(service.dispatch(session, base.id, { ...outside, restart: true }), /授权/)
  await service.report(worker, { kind: 'done', summary: `完成 ${base.title}`, steps: steps.map(({ id }) => ({ stepId: id, status: 'done' })) })
  await assert.rejects(service.dispatch(session, base.id, { ...outside, resume: true }), /授权/)
  assert.match(service.workerStatus(worker), /194：只能使用卡 0/)
  await service.accept(session, base.id)
  for (const task of [change, extra, appended]) await complete(task, await dispatch(task, '0'))
  assert.equal(workers.length, 5)
  const report = '订单 API 验证与超时排查全部完成'
  await service.finish(session, report)
  await nightly.tick()
  const spectator = await machine(url, 'spectator')
  for (const member of [alice, spectator]) {
    const { sharedNights } = await member.api('nightly')
    assert.equal(sharedNights.length, 1)
    const [shared] = sharedNights
    assert.equal(shared.stage, 'done')
    assert.equal(shared.run.finalReport, report)
    assert.equal(shared.plan.tasks.length, 5)
    assert.deepEqual(new Set(shared.plan.tasks.map(task => task.submitter)), new Set(['alice', 'bob']))
    for (const task of shared.plan.tasks) assert.equal(shared.run.tasks[task.id].summary, `完成 ${task.title}`)
  }
  // A separate regression roster cannot lend machines to submitted orders,
  // even for the same job. Its unfinished review cannot delay confirmed tasks.
  now = at(24 + 16)
  const mixedOrder = { ...first, title: '第二晚独立授权' }
  await submit(alice, mixedOrder)
  await runner.api('nightly', { action: 'pending', jobs: [entries[0]], machines: ['199'], machineCards: { 199: ['7'] } })
  const { night: prepared } = await runner.api('nightly', { action: 'prepare' })
  const mixedId = prepared.sessionId
  assert.deepEqual(prepared.prPool.machines, ['199'])
  assert.deepEqual(new Set(prepared.machines), new Set(['194', '199']))
  const [submitted] = prepared.plan.tasks
  await service.startPlan(mixedId, { requirement: '回归', summary: '混合排班' })
  await service.saveTask(mixedId, { ...temporary, id: 'regression', job: entries[0].id, inputs: entries[0].inputs, scope: entries[0].scope, why: '手动添加' })
  await assert.rejects(service.schedule(mixedId, { task: 'regression', machines: ['194'] }), /授权/)
  await assert.rejects(service.schedule(mixedId, { task: submitted.id, machines: ['199'] }), /已确认任务/)
  await service.schedule(mixedId, { task: 'regression', machines: ['199'] })
  await service.planDone(mixedId, {})
  assert.equal(service.nightView(mixedId).stage, 'review')
  now = at(24 + 22)
  await nightly.tick()
  assert.deepEqual(service.nightView(mixedId).plan.tasks.map(item => item.id), [submitted.id])
  assert.match(prompts.at(-1).text, /nightshift_begin/)
  console.log('PASS: HTTP orders, separate authorizations, duplicate jobs and temporary tasks, automatic start, append, assignment conflicts and shared results')
  now = at(48 + 16)
  await checkRouterPreparation()
  await checkAnalysisClock()
  now = at(16)
  await checkNightTime()
} finally {
  Date.now = realNow
  for (const close of cleanup.reverse()) await close()
  if (path.dirname(root) === tmpdir() && path.basename(root).startsWith('nightshift-orders-')) {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}
