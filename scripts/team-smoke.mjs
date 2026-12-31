// Exercise the actual plugin registration, HTTP routes and tools without a model,
// external machines, user credentials or a running DSH instance.
import assert from 'node:assert/strict'
import { createTeamClient } from '../lib/team-client.js'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { EventEmitter, once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'
import { applyReport, beginPlan } from '../lib/model.js'
import { scheduleOf } from '../lib/schedule.js'
import { createService } from '../lib/service.js'
import { createTeamServer } from '../server/index.js'
import { impactBaselines } from '../lib/impact.js'
import { defaults, validPair } from '../lib/pr-repositories.js'

// Return the evidence from one measurement, never splice in an older repository.
function checkBaselines() {
  const now = Date.now()
  const revision = { commit: 'abcdef1', committedAt: now - 1000, ascend: { commit: 'abcdef2', committedAt: now - 5000 } }
  const job = { goals: [{ name: '精度' }] }
  const execution = { status: 'finished', endedAt: now, revision, goals: { 精度: { status: 'pass' } } }
  assert.deepEqual(impactBaselines(job, [execution])[0].revision, revision)
  const partial = { ...execution, revision: { ...revision, commit: 'abcdef3', ascend: null } }
  assert.deepEqual(impactBaselines(job, [partial, execution])[0].revision, partial.revision)
  assert.equal(validPair(['a/b', 'A/B']), false)
  assert.equal(validPair(['a/..', 'a/c']), false)
}
checkBaselines()

// The schedule recommends an order. Only actual assignments constrain dispatch.
async function checkNightAssignments() {
  const night = {
    machines: ['194', '192'], machineFeature: '机器', machineCards: { 192: ['0', '1'] },
    occupied: [{ machine: '194', card: null }, { machine: '192', card: '0' }], // old saved night
  }
  const tasks = ['whole', 'other', 'a', 'b', 'c', 'limited'].map(id => {
    const machine = id === 'limited' ? '192' : '194'
    return { id, title: id, inputs: { 机器: machine }, cards: ['whole', 'other'].includes(id) ? {} : { [machine]: 1 },
      limitMinutes: 5, steps: [], dependsOn: [], deliverables: [] }
  })
  const plan = { id: 'run', tasks, knowledge: [] }
  beginPlan(plan)
  const record = { entered: true, plan, night, runConnectionId: 'team' }
  const store = { peek: () => record, mutate: async (_, change) => change(record) }
  const calls = []
  const host = { lifecycleAvailable: true, spawn: ({ label }) => calls.push(label), send: () => calls.push('send'), interrupt: () => calls.push('interrupt') }
  const service = createService({ store, host, ledger: { features: () => [] }, client: { view: () => ({ connectionId: 'team' }) } })
  const parent = { id: 'router' }
  const dispatch = (id, cards, restart = false) => service.dispatch(parent.id, id, { parent, cards, restart })
  const resume = id => service.dispatch(parent.id, id, { parent, resume: true, message: '重跑' })
  const first = { 194: ['0'] }, second = { 194: ['1'] }
  try {
    assert.equal(service.occupied, undefined)
    const { bars } = scheduleOf(tasks, { night, origin: 0 })
    assert.equal(bars.length, tasks.length)
    assert.ok(bars.find(bar => bar.task.id === 'a').start > 0)
    await assert.rejects(dispatch('limited', { 192: ['3'] }), /授权/)
    await assert.rejects(dispatch('a', { 194: ['0', '1'] }), /张/)
    await dispatch('a', first) // before the two whole-machine tasks
    await assert.rejects(dispatch('whole'), /194/)
    await assert.rejects(dispatch('b', first), /194/)
    await dispatch('b', second)
    await dispatch('limited', { 192: ['0'] })
    applyReport(plan.states.a, tasks.find(task => task.id === 'a'), { kind: 'done', summary: 'cleaned' })
    await dispatch('c', first)
    await assert.rejects(resume('a'), /194/)
    await assert.rejects(dispatch('a', undefined, true), /194/)
    assert.equal(plan.states.a.status, 'review')
    assert.deepEqual(calls, ['a', 'b', 'limited', 'c'])
    await service.skip(parent.id, 'c', 'test')
    await service.skip(parent.id, 'b', 'test')
    await dispatch('whole')
    await assert.rejects(dispatch('other'), /194/)
    await assert.rejects(resume('a'), /194/)
    await assert.rejects(dispatch('a', undefined, true), /194/)
    await service.skip(parent.id, 'whole', 'test')
    await resume('a')
    assert.equal(calls.at(-1), 'send')
    assert.equal(plan.states.a.status, 'running')
    const change = { parent, cards: second, message: '换卡' }
    await assert.rejects(service.dispatch(parent.id, 'a', change), /previousCardsCleaned/)
    await service.dispatch(parent.id, 'a', { ...change, previousCardsCleaned: true })
    assert.deepEqual(plan.states.a.cards, second)
    await assert.rejects(dispatch('other'), /194/)
    await service.skip(parent.id, 'a', 'test')
    tasks.find(task => task.id === 'other').dependsOn = ['limited']
    await assert.rejects(dispatch('other'), /依赖/)
    plan.earlyFinishRequestedAt = Date.now()
    await assert.rejects(dispatch('limited', undefined, true), /提前结束/)
  } finally { service.close() }
}
await checkNightAssignments()

const root = await mkdtemp(path.join(tmpdir(), 'nightwatch-smoke-'))
const previous = process.env.DSH_HOME
const disposers = []
const logger = { info() {}, warn: console.warn }
async function listen(server, port = 0) {
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return `http://127.0.0.1:${server.address().port}`
}
async function close(server) {
  if (server.listening) await new Promise(resolve => server.close(resolve))
}
async function plugin(id) {
  process.env.DSH_HOME = path.join(root, id)
  const routes = new Map(), tools = new Map()
  const register = map => item => { map.set(item.path ?? item.name, item); return () => {} }
  const empty = () => () => {}
  const hooks = new Map(), messages = [], interrupts = [], notices = new EventEmitter()
  const sections = new Map()
  let context, guard, registry, child, startFailure = false, sendFailure = false
  const sessions = id === 'bob' ? ['analysis', 'failed-analysis', 'empty-analysis', 'night'] : []
  function lifecycle(event, runId, stopReason, workerId = child) {
    const handler = hooks.get(`subagent/${event}`)
    assert.ok(handler, `missing subagent/${event} hook`)
    return handler({ id: workerId, runId, stopReason, local: true, provider: 'spawn', parentSessionId: id === 'bob' ? 'night' : id })
  }
  await apply({ logger, connection: {}, on(name, handler) { hooks.set(name, handler); return () => hooks.delete(name) },
    tools: { register: register(tools), guard(fn) { guard = fn; return empty() },
      include(source) { registry = source; return () => {} } },
    workspaceController: {
      async create(request) {
        assert.equal(request.path, path.join(root, id, 'nightshift-workspace'))
        return { workspace: { workspaceId: id }, created: true }
      },
      async rename(request) { assert.deepEqual(request, { workspaceId: id, title: '夜班' }) },
    },
    sessionController: { async prompt(request) { notices.emit('prompt', request.content[0].text) }, async create(request) { assert.deepEqual(request, { workspaceId: id }); return { sessionId: sessions.shift() ?? 'night' } }, async rename() {} },
    subagents: {
      async startActivation({ childId }) {
        if (startFailure) throw new Error('mock start failed')
        child = childId
        await lifecycle('start', `run-${childId}`)
        return { result: new Promise(() => {}) }
      },
      async sendMessage(parent, workerId, content) {
        if (sendFailure) throw new Error('mock send failed')
        messages.push({ from: parent.id, to: workerId, text: content.map(item => item.text).join('') })
      },
      interrupt(workerId) { interrupts.push(workerId) },
    },
    webServer: { register: register(routes) }, effect(fn) { disposers.push(fn()) }, inject() {},
    systemPrompt: { section: register(sections), context(def) { context = def.text; return () => {} } } })
  assert.equal(tools.has('nightshift_occupied'), false)
  const server = createServer((req, res) => routes.get(req.url.split('?')[0]).handler(req, res))
  const base = await listen(server)
  disposers.push(() => close(server))
  const agent = { id }
  async function api(route, body, expected = 200) {
    const res = await fetch(`${base}/api/nightshift/${route}`, body ? { method: 'POST', body: JSON.stringify(body) } : {})
    const json = await res.json()
    assert.equal(res.status, expected, `${route}: ${JSON.stringify(json)}`)
    return json.data
  }
  async function tool(name, args = {}, caller = agent) {
    const key = `nightshift_${name}`
    const definition = tools.get(key) ?? registry.get(key, caller)
    const result = await definition.execute(args, { agent: caller })
    assert.ok(result.ok, `${name}: ${result.text}`)
    return result.text
  }
  const prompt = (caller = agent) => [...sections.values()].map(section => section.text({ agent: caller })).join('\n')
  return { api, tool, prompt, guard, memory: () => context({ agent }), visible: (caller = agent) => registry.getAll(caller).map(tool => tool.name),
    worker: () => ({ id: child }), lifecycle, messages, interrupts, notices,
    failSend(value) { sendFailure = value },
    failStart(value) { startFailure = value }, report: args => tool('report', args, { id: child }) }
}
const collectorId = 'server.collector'
async function collectorEntry(router) {
  const list = JSON.parse(await router.tool('custom_list'))
  for (const item of list) {
    assert.equal(typeof item.available, 'boolean')
    assert.equal(typeof item.reason, 'string')
    if (!item.available) assert.ok(item.reason.trim())
  }
  assert.ok(list.some(item => item.id === 'server.dashboard' && item.available))
  const entry = list.find(item => item.id === collectorId)
  assert.ok(entry)
  return entry
}
async function readCustom(router, id = collectorId) {
  const [header, , ...body] = (await router.tool('custom_read', { id })).split('\n')
  const { connectionId, version } = JSON.parse(header)
  assert.ok(connectionId && version)
  return { id, connectionId, version, content: body.join('\n') }
}
async function expectLive(router, note, after) {
  const deadline = Date.now() + 12_000
  let view
  do {
    view = await router.api('servers')
    const node = view.servers.find(item => item.name === '194')
    if (!view.pending && !view.stale && !node?.stale && node?.cards[0]?.note === note && view.updatedAt !== after) return view
    await new Promise(resolve => setTimeout(resolve, 100))
  } while (Date.now() < deadline)
  assert.fail(`collector did not publish ${note}: ${JSON.stringify(view)}`)
}

// Start with no files, connect two ordinary Routers and never restart or touch the data directory.
async function checkManagedCollector() {
  const start = disposers.length
  const fresh = await createTeamServer({ dir: path.join(root, 'fresh-server'), logger })
  try {
    const url = await listen(fresh)
    async function connect(user) {
      const router = await plugin(user)
      await router.api('team', { action: 'configure', url, user })
      await router.api('action', { action: 'enter', sessionId: user })
      await router.tool('capabilities', { load: ['environment'] })
      return router
    }
    const first = await connect('first'), second = await connect('second')
    assert.equal((await collectorEntry(first)).available, true)
    const template = await readCustom(first)
    assert.ok(template.content.trim())
    const stale = await readCustom(second)
    assert.equal(stale.version, template.version)
    await assert.rejects(readCustom(first, 'server.collector.previous'))
    const source = note => `const rows = [{ name: '194', cards: [{ free: false, owner: '小王', note: '${note}' }, { free: true, owner: '小李' }] }]\nconsole.log(JSON.stringify(rows))`
    const save = (router, base, content) => router.tool('custom_save', { ...base, content })
    const message = await save(first, template, source('first'))
    const initial = await expectLive(second, 'first')
    const cards = initial.servers.find(item => item.name === '194').cards
    assert.equal(cards[0].owner, '小王')
    assert.ok(!cards[1].owner)
    const status = await second.tool('server_status', { machines: ['194'] })
    assert.match(status, /采集识别：小王/)
    assert.doesNotMatch(status, /使用人未知|小李/)
    await assert.rejects(save(second, stale, source('stale')), /重新读取|冲突/)
    const current = await readCustom(second)
    assert.equal(current.content, source('first'))
    assert.notEqual(current.version, template.version)
    assert.equal(initial.scriptVersion, current.version)
    assert.ok(message.includes(current.version.slice(0, 8)))
    await save(second, current, source('second'))
    const updated = await expectLive(first, 'second')
    const latest = await readCustom(first)
    assert.equal(updated.scriptVersion, latest.version)
    assert.equal(latest.content, source('second'))
    for (const [bad, reason] of [
      ['const broken =', /SyntaxError/], ['throw new Error("private diagnostic")', /退出码/],
      ['console.log("not JSON")', /采集输出格式错误/], ['console.log("[]")', /至少需要一台/],
      [source('invalid').replace('free: false', 'free: 1'), /free/],
    ]) {
      await assert.rejects(save(first, latest, bad), error => {
        assert.match(error.message, reason)
        assert.doesNotMatch(error.message, /private diagnostic/)
        return true
      })
      assert.deepEqual(await readCustom(first), latest)
    }
    await second.api('servers?force=1')
    const retained = await expectLive(second, 'second', updated.updatedAt)
    assert.equal(retained.scriptVersion, latest.version)
    const previous = await readCustom(first, 'server.collector.previous')
    assert.equal(previous.content, current.content)
    await assert.rejects(save(first, previous, source('overwrite history')))
    await save(first, latest, previous.content)
    await expectLive(second, 'first')
    assert.equal((await readCustom(second)).content, current.content)
  } finally {
    for (const dispose of disposers.splice(start).reverse()) await dispose?.()
    await close(fresh)
  }
}

let server
try {
  await checkManagedCollector()
  const options = { dir: path.join(root, 'server'), logger }
  await mkdir(options.dir)
  const sample = [{ name: '194', cards: [{ free: false, note: 'busy' }, { free: true, label: 'NPU-1' }] },
    { name: '192', cards: [{ free: true }] }, { name: '191', error: 'private diagnostic' }]
  const script = path.join(root, 'collect.cjs')
  await writeFile(script, `console.log(${JSON.stringify(JSON.stringify(sample))})`)
  const config = path.join(options.dir, 'collector.json')
  await writeFile(config, JSON.stringify({ command: `node "${script}"`, intervalSeconds: 30 }))
  server = await createTeamServer(options)
  const url = await listen(server)
  const a = await plugin('alice'), b = await plugin('bob')
  assert.equal((await a.api('knowledge')).team.configured, false)
  const connect = (host, user, status) => host.api('team', { action: 'configure', url, user }, status)
  await connect(a, '  ', 400)
  await connect(a, 'bad/name', 400)
  const [alice, bob] = await Promise.all([connect(a, ' 张三 '), connect(b, 'bob')])
  assert.equal(alice.user, '张三')
  assert.notEqual(alice.connectionId, bob.connectionId)
  assert.deepEqual(await connect(b, 'bob'), bob)
  const names = async () => (await b.api('team', { action: 'list' })).map(row => row.user).sort()
  assert.deepEqual(await names(), ['bob', '张三'])
  assert.deepEqual(a.visible(), [])
  assert.ok((await b.api('nightly')).canEditShared)
  const post = (action, extra = {}, status) => b.api('servers', { action, connectionId: bob.connectionId, ...extra }, status)
  await b.api('servers', { shared: { command: 'invalid' } }, 400)
  await post('claim', { resources: [{ machine: '192' }], connectionId: alice.connectionId }, 409)
  const snapshot = async () => {
    for (let i = 0; i < 100; i++) {
      const view = await b.api('servers')
      if (!view.pending) return view
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.fail('collector timeout')
  }
  const initial = await snapshot()
  assert.equal(initial.stale, false)
  assert.equal(initial.servers[2].stale, true)
  assert.doesNotMatch(JSON.stringify(initial), /private diagnostic|collect\.cjs/)
  assert.ok(initial.servers[0].cards[0].unknown)
  assert.ok(initial.servers[0].cards[1].available)
  const resources = [{ machine: '194', cards: ['NPU-1'] }, { machine: '192' }]
  const { claim } = await post('claim', { resources, purpose: '调试' })
  await post('hide', { name: '194', hidden: true })
  assert.ok((await snapshot()).servers[0].hidden)
  const other = (await a.api('servers')).servers[0]
  assert.equal(other.hidden, false)
  assert.equal(other.cards[1].available, true)
  assert.ok(other.cards[1].free)
  assert.equal(other.cards[1].claims[0].user, 'bob')
  const fromAlice = { connectionId: alice.connectionId, action: 'claim', resources: [{ machine: '194' }] }
  assert.deepEqual((await a.api('servers', fromAlice)).conflicts, [claim])
  const overlap = await a.api('servers', { ...fromAlice, confirmIds: [claim.id] })
  const manuallyMarked = (await snapshot()).servers[0].cards
  assert.ok(manuallyMarked[0].unknown && manuallyMarked[1].available)
  await post('release', { id: overlap.claim.id }, 403)
  await a.api('servers', { connectionId: alice.connectionId, action: 'release', id: overlap.claim.id })
  assert.equal((await post('history', { machine: '194', user: '张三' })).total, 1)
  const note = '隔离验证'
  const longRule = '规'.repeat(7999) + '尾'
  await a.api('knowledge', { action: 'save', path: '常驻/长规则', body: longRule })
  const page = await a.api('knowledge', { action: 'save', path: '常驻/test', title: 'Rule', description: note, body: 'first rule', note })
  const edit = { action: 'save', entry: page.id, expected: page.updatedAt, note }
  const question = { connectionId: alice.connectionId, entry: page.id, expected: page.updatedAt, selection: 'first rule', action: 'explain' }
  await a.api('knowledge/ask', { ...question, connectionId: bob.connectionId }, 409)
  await a.api('knowledge/ask', { ...question, expected: 'stale' }, 409)
  await a.api('knowledge/ask', { ...question, action: 'save' }, 400)
  await a.api('knowledge/ask', { ...question, selection: 'a'.repeat(6001) }, 400)
  for (const action of ['explain', 'check', 'update', 'script']) {
    assert.equal((await a.api('knowledge/ask', { ...question, action })).sessionId, 'night')
  }
  assert.deepEqual((await a.api('knowledge/links?id=常驻/test')).sources, [])
  await a.api('action', { action: 'enter', sessionId: 'alice' })
  assert.match(a.memory(), /first rule/)
  assert.ok(a.memory().includes(longRule))
  const statusLine = (await a.tool('server_status', { machines: ['194'] })).split('\n').find(line => line.startsWith('194：'))
  assert.match(statusLine, /有负载（无采集署名或服务声明）.*现场空闲/)
  assert.doesNotMatch(statusLine, /bob/)
  assert.ok(a.visible().includes('nightshift_server_claim'))
  const core = a.visible()
  assert.equal(core.length, 8)
  assert.match(a.prompt(), /不建计划、不派 Worker/)
  assert.doesNotMatch(a.prompt(), /nightshift_dispatch|nightshift_task_save|知识维护：/)
  assert.ok(!core.includes('nightshift_server_links'))
  assert.ok(!core.includes('nightshift_plan'))
  await a.tool('capabilities', { load: ['knowledge', 'environment'] })
  assert.match(a.prompt(), /知识维护：/)
  assert.ok(a.visible().includes('nightshift_knowledge_save'))
  {
    // Create through the Router and use the same addresses from search and read.
    const entry = '订单/回调'
    const body = ['先检查版本', '## 旧版', '### 重试', '旧策略', '## 新版', '### 重试', '间隔43秒', '```sh', '# 不是真标题', '```', '###### 例外', '只试一次'].join('\n')
    await a.tool('knowledge_save', { path: entry, body })
    const read = sections => a.tool('knowledge_read', { entry, sections })
    const outline = await read(undefined)
    assert.match(outline, /0 前言[\s\S]*2\.1 重试[\s\S]*2\.1\.1 例外/)
    assert.doesNotMatch(outline, /先检查版本|旧策略|间隔43秒|不是真标题/)
    assert.match(await a.tool('knowledge_search', { query: '间隔43秒' }), /2\.1 新版 > 重试/)
    await assert.rejects(read(['重试']), /同名章节/)
    const branch = await read(['新版 > 重试'])
    assert.match(branch, /间隔43秒[\s\S]*只试一次/)
    assert.doesNotMatch(branch, /旧策略/)
    assert.equal(await read(['2.1', '2.1.1']), branch)
    assert.equal((await read(['全部'])).trimEnd(), `# ${entry}\n\n${body}`)
    const long = '甲'.repeat(2999) + '🛒尾段'
    await a.tool('knowledge_save', { entry, body: long })
    assert.match(await read(undefined), /1:2 正文/)
    assert.equal((await read(['1:2'])).trimEnd(), `# ${entry}\n\n🛒尾段`)
    assert.equal((await read(['正文'])).trimEnd(), `# ${entry}\n\n${long}`)
  }
  const scriptEntry = 'scripts/回显.mjs'
  const source = path.join(root, '回显.mjs')
  await writeFile(source, `import { writeFileSync } from 'node:fs'\nwriteFileSync(process.argv[2], process.argv[3]) // 可选配置 {个人:测试目录}`)
  await a.tool('knowledge_save', { path: scriptEntry, file: source, body: '## 用法\nnode 回显.mjs 输出路径 消息' })
  assert.match(a.prompt(), /从本机母本复制/)
  assert.match(a.memory(), /夜班·脚本母本/)
  assert.ok(a.visible().includes('nightshift_server_links'))
  {
    assert.ok(!core.includes('nightshift_custom_save'))
    assert.equal((await collectorEntry(a)).available, false)
    const read = id => readCustom(a, id)
    await assert.rejects(read('../collector.json'), /未注册/)
    const board = await read('server.dashboard')
    await assert.rejects(a.tool('custom_save', { ...board, content: '{}' }), /看板配置/)
    const data = JSON.parse(board.content)
    data.positions = [{ machine: '194', x: 10, y: 20 }]
    await a.tool('custom_save', { ...board, content: JSON.stringify(data) })
    const topology = (await snapshot()).topology
    assert.deepEqual(topology.positions, data.positions)
    await assert.rejects(a.tool('custom_save', board), /重新读取/)
    const stale = await read(board.id)
    await post('layout', { layoutVersion: topology.layoutVersion, positions: [{ machine: '194', x: 20, y: 10 }] })
    await assert.rejects(a.tool('custom_save', stale), /重新读取/)
    const id = collectorId
    await assert.rejects(read(id))
    const original = await readFile(config, 'utf8')
    const originalContent = await readFile(script, 'utf8')
    const otherScript = path.join(root, 'unrelated.cjs')
    await writeFile(otherScript, 'console.log("[]")')
    const configure = changes => writeFile(config, JSON.stringify({ ...JSON.parse(original), ...changes }))
    for (const changes of [{ remote: { script } }, { teamScript: otherScript }, { teamScript: script, command: '' }]) {
      await configure(changes)
      assert.equal((await collectorEntry(a)).available, false)
      await assert.rejects(read(id))
    }
    assert.equal(await readFile(script, 'utf8'), originalContent)
    await configure({ teamScript: script })
    assert.equal((await collectorEntry(a)).available, true)
    const peer = await createTeamClient({ dir: path.join(root, 'bob', 'nightshift'), logger })
    assert.equal(peer.view().user, 'bob')
    const peerRead = () => peer.call('custom', 'read', { id })
    const before = await peerRead()
    const source = await read(id)
    assert.equal(source.content, await readFile(script, 'utf8'))
    await assert.rejects(a.tool('custom_save', { ...source, content: ' ' }), /非空/)
    const content = source.content.replace('busy', 'updated by Router').replace('\\"private diagnostic\\"', 'true')
    await a.tool('custom_save', { ...source, content })
    assert.equal(await readFile(script, 'utf8'), content)
    await assert.rejects(peer.call('custom', 'save', before), { code: 'conflict' })
    const latest = await peerRead()
    assert.equal(latest.content, content)
    await peer.call('custom', 'save', { id, version: latest.version, content: content.replace('updated by Router', 'updated by peer') })
    assert.match((await read(id)).content, /updated by peer/)
    const refreshed = await expectLive(a, 'updated by peer')
    const published = await read(id)
    await writeFile(config, original)
    await assert.rejects(a.tool('custom_save', published))
    assert.equal(await readFile(script, 'utf8'), published.content)
    await a.api('servers?force=1')
    const local = await expectLive(a, 'updated by peer', refreshed.updatedAt)
    assert.equal(local.scriptVersion, undefined)
    assert.equal(refreshed.topology.positions[0].x, 20)
  }
  await assert.rejects(a.tool('capabilities', { load: ['unknown'] }), /可选能力/)
  assert.ok(a.visible().includes('nightshift_server_links'))
  await a.tool('capabilities', { load: [] })
  assert.deepEqual(a.visible(), core)
  assert.doesNotMatch(a.prompt(), /知识维护：/)
  const directory = await post('directory', { version: 0, teams: [{ name: '开发', members: ['张三'], machines: ['194'] }] })
  assert.deepEqual(directory.views.find(v => v.machine === '194').teams, ['开发'])
  const version = directory.version
  const fromPage = (action, fields) => a.api('servers', { action, connectionId: alice.connectionId, version, ...fields })
  const text = '192 归开发。'
  const { requestId } = await fromPage('environmentPreview', { sessionId: 'alice', text })
  assert.equal((await fromPage('environmentProgress', { requestId })).pending, true)
  assert.equal(JSON.parse(await a.tool('server_rule_draft', { requestId })).draft, text)
  const rule = { id: 'a', kind: 'base', source: text, machines: ['192'], teams: ['开发'], tags: [], note: '' }
  await a.tool('server_rule_preview', { requestId, rules: [rule], summary: '首次分配' })
  assert.deepEqual(a.visible(), core)
  const preview = await fromPage('environmentProgress', { requestId })
  assert.equal((await snapshot()).environment.text, '')
  await fromPage('environmentApply', { token: preview.token })
  assert.equal((await snapshot()).environment.text, text)
  assert.match(await a.tool('server_status', { machines: ['192'] }), /本人团队：开发/)
  assert.deepEqual(b.visible(), [])
  assert.match(await a.tool('server_status'), /bob/)
  const single = [{ machine: '194', cards: ['0'] }]
  const activeIds = async () => (await snapshot()).claims.map(item => item.id).sort()
  for (const resource of [{ machine: '192', cards: ['0'] }, { machine: '191', cards: ['0'] }, { machine: '194' }]) {
    await assert.rejects(a.tool('server_claim', { resources: [resource], purpose: '无有效服务' }), /server_claim:/)
  }
  assert.deepEqual(await activeIds(), [claim.id])
  const conditions = [{ name: '服务', value: 'sample' }]
  await a.tool('capabilities', { load: ['definitions'] })
  await a.tool('job_save', { conditions, doc: 'test document', note })
  const job = (await b.api('overview')).jobs[0]
  assert.equal(job.doc, 'test document')
  await b.api('action', { action: 'enter', sessionId: 'bob' })
  assert.deepEqual(b.visible(), core)
  await b.tool('capabilities', { load: ['definitions'] })
  await b.tool('job_read', { job: job.id })
  await a.tool('job_save', { job: job.id, doc: 'second version', note })
  await b.api('overview') // A page refresh cannot silently advance the Router's edit base.
  await assert.rejects(b.tool('job_save', { job: job.id, doc: 'stale', note }), /已.*变化/)
  assert.equal((await b.api('overview')).jobs[0].doc, 'second version')
  await a.tool('capabilities', { load: ['planning', 'jobs'] })
  assert.ok(!a.visible().includes('nightshift_job_save'))
  await a.tool('plan', { requirement: 'isolation', summary: 'snapshot' })
  assert.ok(a.visible().includes('nightshift_job_read'))
  assert.match(a.prompt(), /仅对关联作业的任务/)
  await a.tool('capabilities', { load: [] })
  assert.match(a.prompt(), /正式计划（/)
  assert.ok(a.visible().includes('nightshift_task_save'))
  const steps = (...ids) => ids.map(id => ({ id, title: id, limitMinutes: 1 }))
  const task = async () => (await a.api('state?sessionId=alice')).plan.tasks[0]
  await a.tool('task_save', { id: 'test', title: 'test', goal: 'check', deliverables: ['test'], job: job.id, limitMinutes: 5,
    steps: steps('start', 'measure', 'clean', 'collect') })
  assert.ok(a.visible().includes('nightshift_job_read'))
  await a.tool('plan_done')
  const planId = (await a.api('state?sessionId=alice')).plan.id
  await a.api('action', { action: 'confirm', sessionId: 'alice', planId })
  await a.tool('begin')
  await a.tool('capabilities', { load: ['knowledge'] })
  assert.ok(a.visible().includes('nightshift_dispatch'))
  assert.ok(!a.visible().includes('nightshift_plan'))
  const dispatch = { task_id: 'test', resources: single }
  a.failStart(true)
  await assert.rejects(a.tool('dispatch', dispatch), /mock start failed/)
  assert.deepEqual(await activeIds(), [claim.id])
  a.failStart(false)
  assert.match(await a.tool('dispatch', dispatch), /本次范围：.*194.*卡 0/)
  assert.deepEqual(await activeIds(), [claim.id])
  assert.deepEqual(a.visible(a.worker()).sort(), [
    'nightshift_knowledge', 'nightshift_knowledge_read', 'nightshift_knowledge_search',
    'nightshift_report', 'nightshift_server_claim', 'nightshift_status',
  ])
  const original = a.worker()
  {
    assert.match(a.prompt(original), /常规执行不必读脚本/)
    const search = await a.tool('knowledge_search', { query: 'writeFileSync' }, original)
    assert.match(search, /脚本源码命中/)
    assert.doesNotMatch(search, /process\.argv/)
    const read = args => a.tool('knowledge_read', { entry: scriptEntry, ...args }, original)
    const notes = await read({ sections: ['全部'] })
    assert.match(notes, /未填的个人配置：测试目录/)
    assert.match(notes, /node 回显.mjs 输出路径 消息/)
    assert.doesNotMatch(notes, /writeFileSync|code=true/)
    const copy = path.join(root, 'execution.mjs'), output = path.join(root, 'result.txt')
    await copyFile(notes.match(/本机母本：(.+)/)[1], copy)
    const run = spawnSync(process.execPath, [copy, output, '本次输入'], { stdio: 'inherit' })
    assert.equal(run.status, 0)
    assert.equal(await readFile(output, 'utf8'), '本次输入')
    assert.match(await read({ code: true, lines: '2-2' }), /process\.argv/)
  }
  const update = (stepId, status) => ({ stepId, status, summary: `${stepId} ${status}` })
  await a.report({ kind: 'progress', summary: 'starting', steps: [update('start', 'running')] })
  await a.report({ kind: 'progress', summary: 'measuring', steps: [update('start', 'done'), update('measure', 'running')] })
  const beforeEdit = await task()
  const revise = (...ids) => a.tool('task_save', { id: 'test', steps: steps(...ids), reason: '补充验证并先收集再清理' })
  await assert.rejects(revise('measure', 'collect', 'clean'), /start/)
  await assert.rejects(revise('start', 'collect', 'clean'), /measure/)
  await revise('start', 'measure', 'verify', 'collect', 'clean')
  const edited = await task()
  assert.equal(edited.worker.sessionId, original.id)
  assert.equal(edited.startedAt, beforeEdit.startedAt)
  assert.deepEqual(edited.steps.slice(0, 2), beforeEdit.steps.slice(0, 2))
  assert.deepEqual(edited.steps.map(item => item.id), ['start', 'measure', 'verify', 'collect', 'clean'])
  assert.equal(edited.steps[2].status, 'pending')
  const workerStatus = () => a.tool('status', {}, original)
  assert.match(await workerStatus(), /verify/)
  await assert.rejects(a.tool('dispatch', { task_id: 'test', wrapUp: true, resume: true }), /收尾不能/)
  // The collector sees a running service on card 0. Only an explicit declaration identifies its user.
  await a.tool('server_claim', { resources: single, purpose: 'Worker 服务已启动' }, a.worker())
  const active = (await snapshot()).claims.find(row => row.source === 'service')
  assert.equal(active.user, '张三')
  assert.equal(active.purpose, 'Worker 服务已启动')
  assert.deepEqual(active.resources, single)
  assert.equal((await snapshot()).servers[0].cards[0].unknown, false)
  // Neither direction of overlap between a manual entry and service declarations is a lock.
  const { claim: manual } = await post('claim', { resources: single, purpose: '保留调试环境' })
  assert.equal(manual.source, 'manual')
  const live = (await a.tool('server_status', { machines: ['194'] })).split('194：')[1].split('\n')[0]
  assert.match(live, /服务声明：张三/)
  assert.doesNotMatch(live, /bob/)
  await b.tool('server_claim', { resources: single, purpose: 'Router 服务已启动' })
  const direct = (await snapshot()).claims.find(row => row.source === 'service' && row.user === 'bob')
  assert.equal(direct.purpose, 'Router 服务已启动')
  const withServices = [claim.id, active.id, direct.id].sort()
  assert.deepEqual(await activeIds(), [...withServices, manual.id].sort())
  await assert.rejects(b.tool('server_release', { id: manual.id }), /只能撤回自动声明/)
  await post('release', { id: manual.id })
  await b.tool('server_claim', { resources: single, purpose: '误报' })
  const mistaken = (await snapshot()).claims.find(row => row.purpose === '误报')
  await b.tool('server_release', { id: mistaken.id })
  assert.deepEqual(await activeIds(), withServices)
  await a.report({ kind: 'done', summary: 'service still running', details: 'mock',
    steps: ['measure', 'verify', 'collect', 'clean'].map(id => update(id, 'done')) })
  const firstReport = await task()
  assert.equal(firstReport.status, 'review')
  await assert.rejects(a.report({ kind: 'done', summary: 'not a new run' }), /不再接收报告/)
  a.failStart(true)
  await assert.rejects(a.tool('dispatch', { task_id: 'test', restart: true }), /mock start failed/)
  a.failStart(false)
  assert.equal((await task()).worker.sessionId, original.id)
  assert.equal((await task()).status, 'review')
  assert.match(await workerStatus(), /service still running/)
  await revise('start', 'measure', 'verify', 'collect', 'clean', 'retest')
  await a.tool('dispatch', { task_id: 'test', resume: true, message: '补测' })
  assert.equal(a.messages.at(-1).to, original.id)
  assert.match(a.messages.at(-1).text, /补测/)
  assert.equal((await task()).startedAt, beforeEdit.startedAt)
  // A previous result must not suppress a new stop notice or turn it into a synthetic result.
  const stopped = once(a.notices, 'prompt', { signal: AbortSignal.timeout(5000) })
  await a.lifecycle('start', 'resumed')
  await a.lifecycle('end', 'resumed', 'error')
  assert.match((await stopped)[0], /test.*error/)
  const interrupted = await task()
  assert.equal(interrupted.status, 'running')
  assert.deepEqual(interrupted.results, firstReport.results)
  assert.match(interrupted.error, /error/)
  await a.lifecycle('start', 'recovered')
  await a.lifecycle('end', 'resumed', 'aborted')
  // Use a serialized mutation as a barrier for outstanding asynchronous lifecycle writes.
  await a.tool('task_save', { id: 'test', reason: '补测预计耗时变化', limitMinutes: 8 })
  assert.equal((await task()).error, null)
  await a.report({ kind: 'progress', summary: 'retest', steps: [update('retest', 'running')] })
  await a.report({ kind: 'done', summary: 'retested', steps: [update('retest', 'done')] })
  assert.deepEqual((await task()).results.map(item => item.version), [1, 2])
  await a.tool('accept', { task_id: 'test' })
  assert.deepEqual(await activeIds(), withServices)
  const changed = await b.api('knowledge', { ...edit, body: 'new rule' })
  await a.api('knowledge', { ...edit, body: 'stale' }, 409)
  assert.match(await a.tool('knowledge_read', { entry: page.id }), /first rule/)
  assert.match(a.memory(), /first rule/)
  assert.equal((await a.api('knowledge/entry?id=常驻/test')).body.trimEnd(), 'new rule')
  const restored = await b.api('knowledge', { action: 'restore', entry: page.id, expected: changed.updatedAt, version: page.updatedAt, note })
  assert.equal(restored.body.trimEnd(), 'first rule')
  await a.api('team', { action: 'configure', url: '', user: '' }, 409)
  await connect(a, '新名字', 409)
  assert.deepEqual(await names(), ['bob', '张三'])
  // A teammate's whole-machine declaration must not block or be modified by a night.
  const existing = await a.api('servers', { ...fromAlice, resources: [{ machine: '190' }] })
  const beforeNight = [...withServices, existing.claim.id].sort()
  await b.tool('jobs')
  await b.tool('feature_save', { name: '机器', input: '机器编号', when: [{ name: '服务', values: ['night'] }], note, reason: note })
  await b.tool('job_save', { conditions: [{ name: '服务', value: 'night' }, { name: '机器', value: '单机' }], note })
  for (const name of ['性能', '混合压测']) {
    await b.tool('jobs')
    await b.tool('goal_save', { name, doc: note, note, reason: note, when: [{ name: '服务', values: ['night'] }] })
  }
  const nightJob = (await b.api('overview')).jobs.find(item => item.id !== job.id)
  await b.tool('jobs')
  await b.tool('job_save', { conditions: [{ name: '服务', value: 'night' }, { name: '机器', value: '双机' }], note })
  const extraJob = (await b.api('overview')).jobs.find(item => item.id !== job.id && item.id !== nightJob.id)
  // No opt-in, runner, machines or PR command needed. Only the cell history contacts GitHub.
  const prSource = await a.api('nightly', { action: 'repositories' })
  assert.deepEqual(prSource.repos, defaults)
  const addresses = { action: 'set-repositories', repos: ['team/core', 'team/adapter'], expectedVersion: prSource.version }
  await a.api('nightly', addresses)
  await a.api('nightly', addresses, 409)
  const { shared } = await b.api('nightly')
  assert.deepEqual(shared.prRepos, addresses.repos)
  for (const key of ['jobs', 'prCommand', 'prTimeoutSeconds']) assert.ok(!(key in shared))
  const originalFetch = globalThis.fetch
  const requests = []
  const now = Date.now()
  try {
    globalThis.fetch = async (url, options) => {
      const { hostname, pathname } = new URL(url)
      if (hostname === '127.0.0.1') return originalFetch(url, options)
      requests.push(pathname)
      const time = new Date(now - 2000).toISOString()
      return Response.json([{ number: 17, merged_at: time, updated_at: time, base: { ref: 'main' }, merge_commit_sha: 'abcdef3' },
        { number: 18, merged_at: null, updated_at: time }])
    }
    const brief = once(b.notices, 'prompt', { signal: AbortSignal.timeout(5000) })
    const analyzing = await b.api('nightly', { action: 'analyze' })
    assert.equal(analyzing.analyzing.sessionId, 'analysis')
    assert.equal(analyzing.isRunner, false)
    const [text] = await brief
    for (const item of [nightJob, extraJob]) assert.ok(!text.includes(item.id))
    assert.doesNotMatch(text, /名单|每晚必跑|拿不准就跑|无有效版本|全部跑/)
    const tools = b.visible({ id: 'analysis' })
    assert.ok(tools.includes('nightshift_jobs') && tools.includes('nightshift_history'))
    const guard = name => b.guard({ name, agent: { id: 'analysis' } })
    for (const name of ['pwsh', 'bash', 'web_fetch', 'nightshift_impact_done']) assert.equal(guard(name), undefined)
    for (const name of ['nightshift_dispatch', 'nightshift_plan', 'nightshift_job_save', 'subagent']) assert.ok(guard(name))
    assert.ok(!tools.includes('nightshift_impact_files') && !tools.includes('nightshift_dispatch'))
    const analyze = (name, args) => b.tool(name, args, { id: 'analysis' })
    assert.ok((await analyze('jobs')).includes(extraJob.id))
    assert.match(await analyze('impact_baselines', { job: extraJob.id }), /混合压测/)
    const prs = addresses.repos.map(repo => ({ repo, number: 17 }))
    const item = { job: nightJob.id, why: '改动仅影响混合压测', scope: [{ goal: '混合压测' }], prs }
    const result = { summary: '双仓修改同一条压测路径', recommendations: [item] }
    await assert.rejects(analyze('impact_done', { ...result, recommendations: [item, item] }))
    await assert.rejects(analyze('impact_done', { ...result, recommendations: [{ ...item, job: 'unknown' }] }))
    await assert.rejects(analyze('impact_done', { ...result, error: '失败' }))
    await assert.rejects(analyze('impact_done', { ...result, recommendations: [{ ...item, prs: [{ repo: 'third/repo', number: 17 }] }] }))
    await analyze('impact_done', result)
    await assert.rejects(analyze('impact_done', result), /已提交/)
    const order = await b.api('nightly')
    assert.equal(order.live, false)
    assert.deepEqual(order.pending.jobs.map(row => row.id), [nightJob.id])
    assert.equal(order.pending.jobs[0].automatic, true)
    assert.deepEqual(order.pending.jobs[0].scope, [{ goal: '混合压测', rows: null }])
    assert.equal(order.pending.analysis.summary, result.summary)
    assert.equal(order.pending.analysis.decisions.length, 1)
    assert.deepEqual(order.pending.analysis.decisions[0].prs, prs)
    assert.equal(order.pending.analysis.decisions[0].why, item.why)
    // Missing evidence is not the same as recommending all jobs or none.
    await b.api('nightly', { action: 'analyze' })
    await b.tool('impact_done', { error: 'GitHub 限流且没有本地仓库' }, { id: 'failed-analysis' })
    const failed = await b.api('nightly')
    assert.match(failed.analysisError, /GitHub 限流/)
    assert.deepEqual(failed.pending.jobs, order.pending.jobs)
    assert.deepEqual(failed.pending.analysis, order.pending.analysis)
    await b.api('nightly', { action: 'analyze' })
    await b.tool('impact_done', { summary: '只有文档改动', recommendations: [] }, { id: 'empty-analysis' })
    const empty = await b.api('nightly')
    assert.deepEqual(empty.pending.jobs, [])
    assert.equal(empty.pending.analysis.summary, '只有文档改动')
    assert.deepEqual(requests, [])
    const history = await b.api('nightly', { action: 'prs-between', branch: 'main',
      from: { commit: 'abcdef1', committedAt: now - 5000 }, to: { commit: 'abcdef2', committedAt: now } })
    assert.deepEqual(history.list.map(pr => pr.number), [17])
    assert.deepEqual(requests, ['/repos/team/core/pulls'])
  } finally { globalThis.fetch = originalFetch }
  await b.api('nightly', { action: 'pending', machines: ['190'], machineCards: { 190: ['0', '3'] }, startAt: '' })
  // Explicitly add a full job after the empty recommendation.
  await b.api('nightly', { action: 'pending', jobs: [{ id: nightJob.id }] })
  await b.api('nightly', { action: 'prepare' })
  const router = (name, args) => b.tool(name, args, { id: 'night' })
  await router('plan', { requirement: note, summary: note })
  const nightDefinition = { id: 'night-test', title: note, why: note, job: nightJob.id, goal: note, deliverables: [note], limitMinutes: 3 }
  const stressOnly = [{ goal: '混合压测' }]
  await assert.rejects(router('task_save', { ...nightDefinition, scope: stressOnly }), /作业单要求测/)
  await router('task_save', nightDefinition)
  await router('schedule', { task: 'night-test', machines: ['190'], cards: { 190: 1 } })
  await router('plan_done')
  assert.ok(b.visible({ id: 'night' }).includes('nightshift_job_read'))
  const adjustNight = (change, scope) => b.api('nightly', { action: 'adjust', job: nightJob.id, change, scope })
  const submitNight = () => b.api('nightly', { action: 'submit' })
  await adjustNight('scope', stressOnly)
  await submitNight()
  await assert.rejects(router('task_save', { id: nightDefinition.id, scope: [...stressOnly, { goal: '性能' }] }), /作业单要求测/)
  await router('task_save', { id: nightDefinition.id, scope: stressOnly })
  await router('plan_done')
  await adjustNight('scope', null)
  await submitNight()
  await router('task_save', { id: nightDefinition.id, scope: [...stressOnly, { goal: '性能' }] })
  await router('plan_done')
  const nightPlan = (await b.api('state?sessionId=night')).plan.id
  await b.api('nightly', { action: 'confirm', planId: nightPlan })
  const nightTools = b.visible({ id: 'night' })
  assert.ok(nightTools.includes('nightshift_begin'))
  await assert.rejects(router('capabilities', { load: ['environment'] }), /可选能力/)
  assert.ok(nightTools.includes('nightshift_schedule'))
  assert.ok(!nightTools.some(name => name.startsWith('nightshift_server_') || name === 'nightshift_pause' || name === 'nightshift_report'))
  assert.doesNotMatch(await router('begin'), /nightshift_server_|登记/)
  assert.deepEqual(await activeIds(), beforeNight)
  await b.api('nightly', { action: 'adjust', job: extraJob.id, change: 'add' })
  await submitNight()
  await assert.rejects(router('task_save', { ...nightDefinition, id: 'extra', job: extraJob.id, reason: note, scope: stressOnly }), /作业单要求测/)
  const activeNight = b.prompt({ id: 'night' })
  assert.match(activeNight, /授权内空闲卡号/)
  assert.doesNotMatch(activeNight, /nightshift_server_|不建计划、不派 Worker/)
  const nightDispatch = { task_id: 'night-test', cards: { 190: ['3'] } }
  await assert.rejects(router('dispatch', { ...nightDispatch, cards: { 190: ['2'] } }), /授权/)
  assert.match(await router('dispatch', nightDispatch), /190.*卡 3/)
  assert.deepEqual(await activeIds(), beforeNight)
  const change = { ...nightDispatch, restart: true, cards: { 190: ['0'] } }
  await assert.rejects(router('dispatch', change), /previousCardsCleaned/)
  assert.match(await router('dispatch', { ...change, previousCardsCleaned: true }), /190.*卡 0/)
  assert.deepEqual(await activeIds(), beforeNight)
  assert.deepEqual(b.visible(b.worker()).sort(), [
    'nightshift_knowledge', 'nightshift_knowledge_read', 'nightshift_knowledge_search',
    'nightshift_report', 'nightshift_status',
  ])
  await b.report({ kind: 'done', summary: 'cleaned', details: 'mock' })
  const nightTask = async () => (await b.api('state?sessionId=night')).plan.tasks[0]
  const current = b.worker()
  b.failSend(true)
  await assert.rejects(router('dispatch', { ...nightDispatch, resume: true, previousCardsCleaned: true, message: '重跑' }), /mock send failed/)
  b.failSend(false)
  assert.equal((await nightTask()).status, 'review')
  assert.equal((await nightTask()).worker.sessionId, current.id)
  assert.match(await router('dispatch', { task_id: 'night-test', resume: true, message: '重跑' }), /190.*卡 0/)
  await b.api('nightly', { action: 'early-finish' })
  const count = b.interrupts.length
  await router('dispatch', { task_id: 'night-test', wrapUp: true })
  assert.deepEqual(b.interrupts.slice(count), [current.id])
  const request = b.messages.at(-1)
  assert.equal(request.to, current.id)
  assert.match(request.text, /立即停止.*不得等待自然结束/)
  const wrapUpId = request.text.match(/wrapUpId=([a-f0-9-]{36})/)?.[1]
  assert.ok(wrapUpId, request.text)
  const cleanup = { kind: 'done', summary: '提前结束，已清理', details: 'mock' }
  await assert.rejects(b.report(cleanup), /wrapUpId/)
  await assert.rejects(b.report({ ...cleanup, wrapUpId: 'stale' }), /wrapUpId/)
  await b.report({ ...cleanup, wrapUpId })
  await router('skip', { task_id: 'night-test', reason: '提前结束，已核实收尾' })
  assert.equal((await nightTask()).status, 'skipped')
  assert.equal((await nightTask()).results.at(-1).wrapUpId, wrapUpId)
  assert.deepEqual(await activeIds(), beforeNight)
  await a.api('servers', { connectionId: alice.connectionId, action: 'release', id: existing.claim.id })
  await b.api('action', { action: 'stop', sessionId: 'night' })
  const port = server.address().port
  await close(server)
  await a.api('action', { action: 'stop', sessionId: 'alice' })
  await writeFile(script, 'process.exitCode = 1')
  server = await createTeamServer(options)
  await listen(server, port)
  const stale = await snapshot()
  assert.ok(stale.stale && stale.error && stale.servers[0].cards.length)
  assert.ok(stale.claims.some(item => item.id === claim.id && item.source === 'manual'))
  assert.deepEqual(await activeIds(), [claim.id])
  await post('release', { id: claim.id })
  assert.equal((await snapshot()).servers[0].cards[1].available, false)
  // A missed sample hides declarations. A confirmed idle card ends only that
  // card, even when nobody opens the board between collector runs.
  async function resample(firstFree, secondFree) {
    await close(server)
    sample[0].cards[0].free = firstFree
    sample[0].cards[1].free = secondFree
    await writeFile(script, `console.log(${JSON.stringify(JSON.stringify(sample))})`)
    server = await createTeamServer(options)
    await listen(server, port)
    return snapshot()
  }
  assert.deepEqual((await resample(false, false)).claims.map(row => row.id).sort(), [active.id, direct.id].sort())
  await b.tool('server_claim', { resources: [{ machine: '194', cards: ['0', 'NPU-1'] }], purpose: '两卡服务' })
  const partial = await resample(true, false)
  assert.deepEqual(partial.claims.map(row => row.resources[0].cards), [['NPU-1']])
  assert.deepEqual((await resample(false, false)).claims, partial.claims)
  assert.deepEqual((await resample(true, true)).claims, [])
  assert.ok((await post('history', { machine: '194' })).items.some(row => row.id === active.id))
  assert.equal((await post('history', { user: 'bob', machine: '192' })).total, 1)
  await a.api('overview')
  const runs = (await b.api('overview')).jobs.find(item => item.id === job.id).runs
  assert.equal(runs.length, 1)
  assert.equal(runs[0].origin.user, '张三')
  {
    const detail = await b.api(`run?runId=${planId}`)
    // A page draft and a Router read must survive unrelated background refreshes
    // without being silently rebased onto another member's changes.
    const edit = (host, base, action, input, status) => host.api('edit', { base, action, input }, status)
    const patch = { runId: planId, taskId: 'test', report: '复测证据已核对' }
    await a.tool('capabilities', { load: ['history'] })
    await a.tool('history', { run_id: planId })
    const updated = await edit(b, detail.editBase, 'editResults', patch)
    assert.notEqual(updated.editBase, detail.editBase)
    await edit(b, detail.editBase, 'editResults', patch, 409)
    await a.api('overview')
    const correction = { run_id: planId, task_id: 'test', report: '更新团队记录', reason: '核对执行过程' }
    await assert.rejects(a.tool('result_edit', correction), /已.*变化/)
    assert.match(await a.tool('history', { run_id: planId, task_id: 'test' }), /复测证据已核对/)
    await a.tool('result_edit', correction)
    const page = await b.api('edit', { action: 'changes', limit: 2 })
    const [routerEdit, manualEdit] = page.changes
    assert.equal(routerEdit.user, '张三')
    assert.equal(routerEdit.source, 'router')
    assert.equal(routerEdit.before.report, patch.report)
    assert.equal(manualEdit.source, 'page')
    assert.equal(manualEdit.user, 'bob')
    assert.equal(manualEdit.canRestore, false)
    assert.match(await a.tool('changes', { change_id: routerEdit.id }), /更新团队记录/)
    const latest = (await b.api('overview')).editBase
    await b.api('edit', { action: 'restore', base: latest, id: manualEdit.id }, 409)
    const reverted = await b.api('edit', { action: 'restore', base: latest, id: routerEdit.id })
    assert.match(await a.tool('history', { run_id: planId, task_id: 'test' }), /复测证据已核对/)
    const changedJob = await edit(b, reverted.editBase, 'saveJob', { job: job.id, doc: '页面维护文档' })
    assert.equal((await a.api('overview')).jobs.find(item => item.id === job.id).doc, '页面维护文档')
    const [jobEdit, undo] = (await b.api('edit', { action: 'changes', limit: 2 })).changes
    assert.equal(undo.restoredFrom, routerEdit.id)
    await b.api('edit', { action: 'restore', base: changedJob.editBase, id: jobEdit.id })
    assert.equal((await a.api('overview')).jobs.find(item => item.id === job.id).doc, 'second version')
  }
  assert.equal((await b.api('knowledge?q=first')).entries.length, 1)

  // A run with a job's task is the team's record: new work starts a new plan.
  await a.tool('capabilities', { load: ['planning'] })
  await assert.rejects(a.tool('task_save', { id: 'late', title: 'late', originalPrompt: 'late', goal: 'late', deliverables: ['late'], limitMinutes: 5, reason: note }), /先用 nightshift_plan 开始/)
  // One continuous validation with a Worker, without a job or team definition changes.
  const standalone = () => {
    assert.ok(!a.visible().some(name => /^nightshift_(job|goal|feature)/.test(name)))
    assert.doesNotMatch(a.prompt(), /先把要做的事规范化成作业|仅对关联作业的任务/)
  }
  standalone() // The previous linked plan has ended.
  assert.match(a.prompt(), /无相反证据时默认可复用/)
  const requirement = '独立验证：准备、连续八个场景、恢复'
  await a.tool('plan', { requirement, summary: requirement })
  const sequence = steps('prepare', ...Array.from({ length: 8 }, (_, i) => 'case' + i), 'restore')
  await a.tool('task_save', { id: 'once', originalPrompt: requirement, title: requirement, goal: requirement,
    deliverables: ['逐步证据与结论'], steps: sequence })
  await a.tool('plan_done')
  standalone()
  const standalonePlan = (await a.api('state?sessionId=alice')).plan
  assert.equal(standalonePlan.tasks.length, 1)
  await a.api('action', { action: 'confirm', sessionId: 'alice', planId: standalonePlan.id })
  await a.tool('begin')
  standalone()
  await a.tool('dispatch', { task_id: 'once', resources: single })
  assert.match(a.prompt(a.worker()), /执行前按需核实/)
  // Stop one running task and skip one pending task, without ending the plan.
  const continuing = a.worker()
  for (const id of ['cleanup', 'pending']) {
    await a.tool('task_save', { id, title: id, originalPrompt: id, goal: id, deliverables: ['记录'], limitMinutes: 5, reason: '追加验证' })
  }
  await a.tool('dispatch', { task_id: 'cleanup' })
  const stopping = a.worker()
  const prior = a.interrupts.length
  await a.tool('dispatch', { task_id: 'cleanup', wrapUp: true })
  assert.deepEqual(a.interrupts.slice(prior), [stopping.id])
  const localId = a.messages.at(-1).text.match(/wrapUpId=([a-f0-9-]{36})/)?.[1]
  assert.ok(localId)
  await a.tool('skip', { task_id: 'pending', reason: '不再下发' })
  await assert.rejects(a.tool('dispatch', { task_id: 'cleanup', restart: true }), /收尾/)
  await assert.rejects(a.report(cleanup), /wrapUpId/)
  await a.report({ ...cleanup, wrapUpId: localId })
  assert.match(await a.tool('status'), /其中 cleanup 交的是做完了的收尾报告/)
  assert.match(await a.tool('skip', { task_id: 'cleanup', reason: '已核实清理' }), /收尾报告留在任务里/)
  const mixed = (await a.api('state?sessionId=alice')).plan
  assert.ok(!mixed.earlyFinishRequestedAt)
  assert.deepEqual(mixed.tasks.map(t => t.status), ['running', 'skipped', 'skipped'])
  await a.tool('report', { kind: 'done', summary: 'mock', steps: sequence.map(({ id }) => ({ stepId: id, status: 'done' })) }, continuing)
  await a.tool('accept', { task_id: 'once' })
  const finished = await a.tool('finish', { report: 'mock' })
  assert.doesNotMatch(finished, /nightshift_goal_save|nightshift_job_save/)
  assert.deepEqual(a.visible(), core)
  // Another scenario after the report goes on in the same run; what is there stays.
  const ended = (await a.api('state?sessionId=alice')).plan
  assert.match(await a.tool('status'), /补验证或加场景/)
  await a.tool('capabilities', { load: ['planning'] })
  assert.match(a.prompt(), /接在原计划后面/)
  const more = { id: 'more', title: '补充场景', originalPrompt: '再验证一个场景', goal: '验证', deliverables: ['结论'], limitMinutes: 5, dependsOn: ['once'] }
  await assert.rejects(a.tool('task_save', more), /reason/)
  await assert.rejects(a.tool('task_save', { id: 'once', goal: '改写', reason: '重写' }), /新 id/)
  assert.deepEqual((await a.api('state?sessionId=alice')).plan, ended)
  assert.match(await a.tool('task_save', { ...more, reason: '用户要求' }), /原计划后面追加/)
  const continued = (await a.api('state?sessionId=alice')).plan
  assert.equal(continued.id, ended.id)
  assert.equal(continued.status, 'running')
  assert.deepEqual(continued.tasks.slice(0, 3), ended.tasks)
  await a.tool('dispatch', { task_id: 'more' })
  await a.report({ kind: 'done', summary: 'more done' })
  await a.tool('accept', { task_id: 'more' })
  await a.tool('finish', { report: 'mock and more' })
  const local = JSON.parse(await readFile(path.join(root, 'alice', 'nightshift', 'private-runs', 'index.json'), 'utf8')).filter(item => item.row.runId === ended.id)
  assert.equal(local.length, 1)
  assert.deepEqual(local[0].row.tasks.map(item => item.id), ['once', 'cleanup', 'pending', 'more'])
  assert.equal((await a.api('state?sessionId=alice')).plan.finalReport, 'mock and more')
  assert.deepEqual(a.visible(), core)
  assert.equal((await a.api('overview')).jobs.find(item => item.id === job.id).runs.length, 1)
  assert.deepEqual(await names(), ['bob', '张三'])
  await close(server)
  const claimsFile = path.join(options.dir, 'claims.json')
  const saved = JSON.parse(await readFile(claimsFile, 'utf8'))
  const old = { user: 'bob', startedAt: new Date().toISOString(), resources: [{ machine: '189' }] }
  saved.items.push({ ...old, source: 'manual', id: 'keep' }, { ...old, source: 'router', id: 'legacy-router' },
    { ...old, source: 'task', id: 'legacy-task', planId, taskId: 'test' })
  await writeFile(claimsFile, JSON.stringify(saved))
  const membersFile = path.join(options.dir, 'members.json')
  const connectionFile = path.join(root, 'team-connection.json')
  const { id } = JSON.parse(await readFile(membersFile, 'utf8'))
  const members = [{ user: '张三' }]
  await writeFile(membersFile, JSON.stringify({ version: 1, id, members: [{ ...members[0], role: 'admin', hash: 'a'.repeat(64) }] }))
  const connection = { url, user: '张三', serverId: id }
  await writeFile(connectionFile, JSON.stringify({ version: 1, ...connection, role: 'admin', token: 'legacy' }))
  server = await createTeamServer(options)
  await listen(server, port)
  assert.deepEqual(await activeIds(), ['keep'])
  assert.deepEqual((await post('history', { machine: '189' })).items.map(row => row.id).sort(), ['legacy-router', 'legacy-task'])
  const migrated = await createTeamClient({ dir: root, logger })
  assert.match(await a.tool('capabilities', { load: ['history'] }), /history/)
  assert.match(await a.tool('history', { run_id: planId, task_id: 'test' }), /复测证据已核对/)
  assert.ok((await a.api('edit', { action: 'changes' })).changes.some(entry => entry.restoredFrom && entry.source === 'page'))
  assert.deepEqual(await migrated.check(), alice)
  assert.deepEqual(JSON.parse(await readFile(connectionFile, 'utf8')), { version: 2, ...connection })
  assert.deepEqual(JSON.parse(await readFile(membersFile, 'utf8')), { version: 2, id, members })
  console.log('PASS: central collector, independent manual claims, live Router/Worker service declarations, history, dispatch without claims, nightly isolation and card assignment, acceptance, name registration, revisions, run isolation, offline stop, restart, retry and migration')
} finally {
  for (const dispose of disposers.reverse()) await dispose?.()
  if (server) await close(server)
  if (previous === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previous
  if (path.dirname(root) === path.resolve(tmpdir()) && path.basename(root).startsWith('nightwatch-smoke-')) await rm(root, { recursive: true, force: true })
}
