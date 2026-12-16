// Exercise the actual plugin registration, HTTP routes and tools without a model,
// external machines, user credentials or a running DSH instance.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply } from '../lib/index.js'
import { createTeamServer } from '../server/index.js'

const root = await mkdtemp(path.join(tmpdir(), 'nightwatch-smoke-'))
const previous = process.env.DSH_HOME
const disposers = []
const adminToken = randomUUID(), token = randomUUID()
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
  let context
  await apply({ logger, connection: {}, tools: { register: register(tools), guard: empty },
    webServer: { register: register(routes) }, effect(fn) { disposers.push(fn()) }, inject() {},
    systemPrompt: { section: empty, context(def) { context = def.text; return () => {} } } })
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
  async function tool(name, args = {}) {
    const result = await tools.get(`nightshift_${name}`).execute(args, { agent })
    assert.ok(result.ok, `${name}: ${result.text}`)
    return result.text
  }
  return { api, tool, memory: () => context({ agent }) }
}
let server
try {
  const options = { dir: path.join(root, 'server'), adminToken, logger }
  server = await createTeamServer(options)
  const url = await listen(server)
  const a = await plugin('alice'), b = await plugin('bob')
  assert.equal((await a.api('knowledge')).team.configured, false)
  const admin = await a.api('team', { action: 'configure', url, token: adminToken })
  assert.equal(admin.role, 'admin')
  assert.ok(!JSON.stringify(admin).includes(adminToken))
  await a.api('team', { action: 'add', user: 'bob', role: 'member', token })
  await b.api('team', { action: 'configure', url, token })
  await b.api('team', { action: 'list' }, 403)
  const note = '隔离验证'
  const page = await a.api('knowledge', { action: 'save', path: '常驻/test', title: 'Rule', description: note, body: 'first rule', note })
  const edit = { action: 'save', entry: page.id, expected: page.updatedAt, note }
  await a.api('action', { action: 'enter', sessionId: 'alice' })
  assert.match(a.memory(), /first rule/)
  const conditions = [{ name: '服务', value: 'sample' }]
  await a.tool('job_save', { conditions, doc: 'test document', note })
  const job = (await b.api('overview')).jobs[0]
  assert.equal(job.doc, 'test document')
  await b.api('action', { action: 'enter', sessionId: 'bob' })
  await b.tool('job_read', { job: job.id })
  await a.tool('job_save', { job: job.id, doc: 'second version', note })
  await b.api('overview') // A page refresh cannot silently advance the Router's edit base.
  await assert.rejects(b.tool('job_save', { job: job.id, doc: 'stale', note }), /已.*变化/)
  assert.equal((await b.api('overview')).jobs[0].doc, 'second version')
  await a.tool('plan', { requirement: 'isolation', summary: 'snapshot' })
  await a.tool('task_save', { id: 'test', title: 'test', goal: 'check', deliverables: ['test'], job: job.id, limitMinutes: 5 })
  await a.tool('plan_done')
  const planId = (await a.api('state?sessionId=alice')).plan.id
  await a.api('action', { action: 'confirm', sessionId: 'alice', planId })
  await a.tool('begin')
  const changed = await b.api('knowledge', { ...edit, body: 'new rule' })
  await a.api('knowledge', { ...edit, body: 'stale' }, 409)
  assert.match(await a.tool('knowledge_read', { entry: page.id }), /first rule/)
  assert.match(a.memory(), /first rule/)
  assert.equal((await a.api('knowledge/entry?id=常驻/test')).body.trimEnd(), 'new rule')
  const restored = await b.api('knowledge', { action: 'restore', entry: page.id, expected: changed.updatedAt, version: page.updatedAt, note })
  assert.equal(restored.body.trimEnd(), 'first rule')
  await a.api('team', { action: 'configure', url: '', token: '' }, 409)
  const port = server.address().port
  await close(server)
  await a.api('action', { action: 'stop', sessionId: 'alice' })
  server = await createTeamServer(options)
  await listen(server, port)
  await a.api('overview')
  const runs = (await b.api('overview')).jobs[0].runs
  assert.equal(runs.length, 1)
  assert.equal(runs[0].origin.user, 'admin')
  await b.api(`run?runId=${planId}`)
  assert.equal((await b.api('knowledge?q=first')).entries.length, 1)
  await a.api('team', { action: 'remove', user: 'bob' })
  assert.equal((await b.api('knowledge')).team.user, '')
  console.log('PASS: two plugin hosts, HTTP roles, knowledge revisions, run isolation, offline stop, restart and retry')
} finally {
  for (const dispose of disposers.reverse()) await dispose?.()
  if (server) await close(server)
  if (previous === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previous
  if (path.dirname(root) === path.resolve(tmpdir()) && path.basename(root).startsWith('nightwatch-smoke-')) await rm(root, { recursive: true, force: true })
}
