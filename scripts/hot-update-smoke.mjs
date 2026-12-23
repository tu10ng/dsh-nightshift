// npm run build && node scripts/hot-update-smoke.mjs DSH-lib/bin.js playwright-core/index.mjs
// No model calls: keep a real session Agent and query its DSH registry at each step.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { createTeamServer } from '../server/index.js'

const [bin, playwright] = process.argv.slice(2)
assert.ok(bin && playwright, 'Expected DSH-lib/bin.js playwright-core/index.mjs')
const { chromium } = await import(pathToFileURL(resolve(playwright)))
const root = await mkdtemp(join(tmpdir(), 'nightshift-hot-'))
const file = (...parts) => join(root, ...parts)
const read = path => readFile(path, 'utf8')
const [initial, next, badBackend, badBrowser] = ['0.8.0', '0.8.1', '0.8.2', '0.8.3']
const reports = []
const updates = { report: row => reports.push(row) }
const publish = version => Object.assign(updates, { version, manifest: file(version, 'release.json'), runtime: file(version, 'runtime.gz'), plugin: file(version, 'plugin.tgz') })

// Included only in the temporary source copy. The scope is kept across reloads,
// not reconstructed from a matching id. The session is created without prompting.
function probe(ctx, version) {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/api/nightshift/test-probe', async handler(request, response) {
    try {
      if (request.method !== 'POST' || ctx.connection.requestRejection?.(request)) throw Error('Forbidden')
      let body = ''
      for await (const chunk of request) body += chunk
      const { name, args } = JSON.parse(body)
      if (args?.hold !== undefined) globalThis.hotHold = args.hold
      const controller = ctx.sessionController
      if (!globalThis.hotAgent) {
        const { sessionId } = await controller.create({ cwd: process.cwd() })
        const result = await controller.resolveAgent(sessionId)
        if (result.error) throw result.error
        globalThis.hotAgent = result.agent
      }
      const agent = globalThis.hotAgent
      if ((await controller.resolveAgent(agent.id)).agent !== agent) throw Error('Original Agent was replaced')
      const tools = ctx.tools.getAll(agent).filter(tool => tool.name.startsWith('nightshift_'))
      const tool = name && ctx.tools.get('nightshift_' + name, agent)
      if (name && !tool) throw Error(`Missing ${name}: ${tools.map(t => t.name)}`)
      const result = tool && await tool.execute(args, { agent })
      if (result && !result.ok) throw Error(result.text)
      response.end(JSON.stringify({ sessionId: agent.id, version, names: tools.map(t => t.name), description: tool?.description, result }))
    } catch (error) { response.end(JSON.stringify({ error: error.stack })) }
  } }), 'test: hot update')
}

async function build() {
  const source = file('source')
  for (const name of ['lib', 'release', 'manager', 'server', 'locale', 'package.json', 'icon.svg', 'cordis.patch.yml']) {
    await cp(resolve(name), join(source, name), { recursive: true })
  }
  const key = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })
  const backend = await read(file('source', 'lib', 'index.js'))
  const browser = await read(file('source', 'lib', 'client.js'))
  const tools = await read(file('source', 'lib', 'tools.js'))
  const capabilities = await read(file('source', 'lib', 'capabilities.js'))
  function instrument(text, marker, addition) {
    assert.ok(text.includes(marker), `Missing fixture hook: ${marker}`)
    return text.replace(marker, () => marker + addition)
  }
  for (const version of [initial, next, badBackend, badBrowser]) {
    const fail = version === badBackend ? 'throw Error("intentional backend failure");' : ''
    const js = instrument(backend, 'async function apply(ctx, config, loaderStatus) {', `\n  (${probe})(ctx, VERSION);`)
      .replace("agents?.get(sessionId)?.status === 'running'", "(globalThis.hotHold || agents?.get(sessionId)?.status === 'running')")
    await writeFile(file('source', 'lib', 'index.js'), instrument(js, "'nightshift: prompt')", ';' + fail))
    const status = tools.match(/name: 'nightshift_status',\s*description: '/)[0]
    const tagged = instrument(tools, status, `test-${version} `)
    // An extra definition in the second release must disappear again on rollback.
    const extra = "tool({ name: 'nightshift_hot_test', description: 'test', guard: router, run: () => 'ok' }),"
    await writeFile(file('source', 'lib', 'tools.js'), version === next ? instrument(tagged, 'return [', extra) : tagged)
    await writeFile(file('source', 'lib', 'capabilities.js'), version === next ? instrument(capabilities, "const core = '", 'hot_test ') : capabilities)
    const marker = `\n    (window.mounts ??= []).push('${version}'); ctx.effect(() => () => window.mounts.splice(window.mounts.indexOf('${version}'), 1), 'test: mount');`
    await writeFile(file('source', 'lib', 'client.js'), instrument(browser, 'apply(ctx) {', marker + (version === badBrowser ? 'window.failedBrowser = true; throw Error("intentional browser failure");' : '')))
    await writeFile(file('notes.md'), version)
    execFileSync(process.execPath, [resolve('scripts/release.mjs'), version, file(version), file('notes.md')], {
      cwd: source, stdio: 'inherit', env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root, NIGHTSHIFT_SIGNING_KEY: key },
    })
  }
}

let host, closed, browser, server, timer, logs = ''
async function start() {
  const options = { cwd: root, env: { ...process.env, DSH_HOME: file('home'), NIGHTSHIFT_TEST_POLL_MS: '1000' } }
  const args = [resolve(bin), 'web']
  execFileSync(process.execPath, [...args, '--dump-config'], { ...options, stdio: 'ignore' })
  const profile = file('home', 'profiles', 'web')
  const folder = join(profile, 'node_modules', 'dsh-nightshift')
  await mkdir(folder, { recursive: true })
  execFileSync('tar', ['-xzf', '-', '--strip-components=1'], { cwd: folder, input: await readFile(updates.plugin) })
  const manifest = join(profile, 'package.json')
  const config = JSON.parse(await read(manifest))
  config.dsh.profile.bundles.push('dsh-nightshift')
  config.dependencies['dsh-nightshift'] = initial
  await writeFile(manifest, JSON.stringify(config))
  host = spawn(process.execPath, [...args, '--no-open', '--host', '127.0.0.1', '--port', '0'], options)
  closed = once(host, 'close')
  const url = await new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Error('DSH startup timed out')), 30000)
    host.once('error', reject)
    host.once('exit', code => reject(Error(`DSH exit ${code}`)))
    for (const stream of [host.stdout, host.stderr]) stream.on('data', data => {
      logs += data
      const match = logs.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[\w.-]+/)
      if (match) resolve(match[0])
    })
  })
  clearTimeout(timer)
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'msedge', headless: true })
  const page = await browser.newPage()
  page.on('pageerror', error => console.warn(error.message))
  page.on('console', msg => { if (['error', 'warning'].includes(msg.type()) && /nightshift|夜班|intentional/i.test(msg.text())) console.warn(msg.text().slice(0, 500)) })
  await page.goto(url)
  await page.getByText('夜班', { exact: true }).first().waitFor({ state: 'attached', timeout: 15000 })
  await page.evaluate(() => { window.hotDocument = true })
  return page
}

async function until(label, check) {
  const end = Date.now() + 20000
  do {
    if (await check()) return
    await delay(150)
  } while (Date.now() < end)
  throw Error(`Timed out: ${label}`)
}

async function test(page) {
  const api = (path, body) => page.evaluate(async ([path, body]) => {
    const response = await fetch('/api/nightshift/' + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})
    if (path === 'live' && response.status === 503) return {}
    if (!response.ok) throw Error(`${path}: ${response.status} ${await response.text()}`)
    const value = await response.json()
    if (value.error) throw Error(value.error)
    return value.data ?? value
  }, [path, body])
  const tool = (name, args = {}) => api('test-probe', { name, args })
  await api('team', { action: 'configure', user: 'test', url: `http://127.0.0.1:${server.address().port}` })
  const { sessionId } = await tool()
  const action = (action, planId) => api('action', { action, sessionId, planId })
  await action('enter')
  const verify = async version => {
    const result = await tool('status')
    assert.equal(result.sessionId, sessionId)
    assert.equal(result.version, version)
    assert.ok(result.description.startsWith(`test-${version} `), result.description)
    assert.ok(result.result.ok)
    assert.equal(new Set(result.names).size, result.names.length)
    assert.equal(result.names.includes('nightshift_hot_test'), version === next)
    if (version === next) assert.equal((await tool('hot_test')).result.text, 'ok')
    assert.equal((await api('version')).version, version)
    assert.ok((await api('overview')).connected)
    assert.equal(await page.evaluate(() => window.hotDocument), true, 'DSH page reloaded')
    assert.deepEqual(await page.evaluate(() => window.mounts), [version])
    assert.equal(host.exitCode, null)
  }
  await verify(initial)
  console.log('Real DSH, authenticated browser and existing Router Agent:', initial)
  await tool('capabilities', { load: ['planning'] })
  await tool('plan', { requirement: 'check', summary: 'check' })
  await tool('task_save', { id: 'check', originalPrompt: 'check', title: 'check', goal: 'check', deliverables: ['check'], steps: [{ id: 'step', title: 'step', limitMinutes: 1 }] })
  await tool('plan_done')
  const state = () => api(`state?sessionId=${sessionId}`)
  await action('confirm', (await state()).plan.id)
  await tool('begin')
  assert.equal((await state()).plan.status, 'running')
  const live = () => api('live')
  let previous = await live()
  const switched = async version => {
    await until(`mount ${version}`, async () => {
      const current = await live()
      return current.version === version && current.generation !== previous.generation && await page.evaluate(v => window.mounts.length === 1 && window.mounts[0] === v, version)
    })
    previous = await live()
    await verify(version)
    console.log('Generation', previous.generation, 'active:', version)
  }
  await tool(null, { hold: true })
  publish(next)
  await until('automatic check while busy', () => reports.some(row => row.version === initial && row.target === next && row.busy && row.activity?.includes('Router 执行中')))
  assert.ok((await api('version')).blockers.some(row => row.sessionId === sessionId))
  assert.ok(!JSON.stringify(reports).includes(sessionId))
  await delay(2200)
  assert.deepEqual(await live(), previous)
  assert.equal((await state()).plan.status, 'running')
  console.log('Busy plan deferred switch')
  // Simulate a mounted editor with an unsaved draft through one complete browser poll.
  await page.evaluate(() => {
    const editor = document.createElement('textarea')
    editor.dataset.nwDraft = 'smoke'
    editor.value = 'unsaved'
    document.body.append(editor)
  })
  await tool(null, { hold: false })
  await until('backend ready', async () => (await live()).version === next)
  assert.equal((await state()).plan.status, 'running')
  await action('stop')
  await delay(5500)
  assert.deepEqual(await page.evaluate(() => window.mounts), [initial])
  const draft = page.locator('[data-nw-draft="smoke"]')
  assert.equal(await draft.inputValue(), 'unsaved')
  await draft.evaluate(node => node.remove())
  await switched(next)
  assert.equal((await state()).plan.status, 'stopped')
  for (const version of [initial, next, initial, next]) {
    publish(version)
    await switched(version)
  }
  for (const version of [badBackend, badBrowser]) {
    publish(version)
    await until(`failure ${version}`, () => reports.some(row => row.target === version && row.version === next && row.state.includes('更新失败')))
    await switched(next)
    const failure = await api('version')
    console.log('Preserved working version after failure:', version, failure.error)
    assert.equal(failure.state, '更新失败')
    if (version === badBrowser) assert.ok(await page.evaluate(() => window.failedBrowser))
    await delay(5500)
    assert.deepEqual(await live(), previous, 'failed generation must not loop')
    await verify(next)
  }
  publish(initial)
  await switched(initial)
  assert.equal(new Set(reports.map(row => row.id)).size, 1)
  console.log('Hot upgrade, rollback, recovery and Agent identity OK; DSH pid', host.pid)
}

try {
  await build()
  publish(initial)
  server = await createTeamServer({ dir: file('team'), updates })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await test(await start())
} catch (error) {
  console.error(logs.replace(/token=\S+/g, 'token=REDACTED').slice(-3200))
  console.error(reports.slice(-5).map(({ version, target, state }) => ({ version, target, state })))
  throw error
} finally {
  clearTimeout(timer)
  await browser?.close()
  host?.kill()
  await closed
  if (server?.listening) await new Promise(resolve => server.close(resolve))
  assert.equal(dirname(root), resolve(tmpdir()))
  assert.ok(basename(root).startsWith('nightshift-hot-'))
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
}
