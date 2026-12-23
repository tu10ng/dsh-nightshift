// node scripts/loader-smoke.mjs [DSH-bin.js playwright-core/index.mjs [plugin.tgz]]
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { once } from 'node:events'

const [bin, playwright, tarball] = process.argv.slice(2)
const root = await mkdtemp(join(tmpdir(), 'nightshift-loader-'))
const read = file => readFile(file, 'utf8')
const moduleUrl = file => pathToFileURL(resolve(file)).href
const source = file => new URL(`../${file}`, import.meta.url)
const plugin = JSON.parse(await read(source('package.json')))

async function fixture(folder, broken = false) {
  await mkdir(join(folder, 'initial'), { recursive: true })
  await mkdir(join(folder, 'next'))
  for (const file of ['loader.mjs', 'client.js']) await cp(source(`release/${file}`), join(folder, file))
  for (const file of ['cordis.patch.yml', 'icon.svg', 'locale']) await cp(source(file), join(folder, file), { recursive: true })
  await writeFile(join(folder, 'package.json'), JSON.stringify({ ...plugin, exports: { ...plugin.exports, '.': './loader.mjs', './client': './client.js' } }))
  await writeFile(join(folder, 'selection.mjs'), [
    'function selection(name) {',
    `  return { dir: import.meta.dirname + '/' + name, version: ${JSON.stringify(plugin.version)}, status: { installed: ${JSON.stringify(plugin.version)} } }`,
    '}',
    'export function selectRelease() { return { ...selection("next"), fallback: selection("initial") } }',
  ].join('\n'))
  for (const version of ['initial', 'next']) {
    const backend = broken && version === 'next' ? 'throw Error("expected broken candidate")' : `export * from '${new URL('../lib/index.js', import.meta.url).href}'`
    await writeFile(join(folder, version, 'backend.mjs'), backend)
    await cp(source('lib/client.js'), join(folder, version, 'browser.js'))
  }
}

async function check(broken) {
  const folder = join(root, broken ? 'fallback' : 'candidate')
  await fixture(folder, broken)
  const expected = broken ? 'initial' : 'next'
  // Replace the fixture's business logic so we can test update start/disposal
  // without requiring any host services, a network connection or user data.
  await writeFile(join(folder, expected, 'backend.mjs'), `export const name='nightshift', inject=[], VERSION='${plugin.version}', apply=async (ctx, config, status)=>{ status.busy=()=>false; ctx.logger.info('${expected}'); ctx.effect(()=>()=>ctx.logger.info('closed')) }`)
  const warnings = []
  const warn = console.warn
  console.warn = (...args) => warnings.push(args)
  let entry
  try { entry = await import(moduleUrl(join(folder, 'loader.mjs'))) } finally { console.warn = warn }
  if (broken) assert.equal(warnings[0][1].message, 'expected broken candidate')
  else assert.equal(warnings.length, 0)
  const events = [], disposers = []
  let route, rejected
  await entry.apply({
    effect(start) { disposers.push(start()) },
    plugin(plugin) { return { await: () => plugin.apply(this) } },
    logger: { info(message) { events.push(message) } },
    connection: { requestRejection: () => rejected },
    webServer: { register(value) { route = value; return () => events.push('unregistered') } },
  })
  assert.deepEqual(events, [expected])
  assert.equal(route.path, '/api/nightshift/browser.mjs')
  const request = (method, status) => {
    rejected = status
    const response = { headers: {}, setHeader(k, v) { this.headers[k] = v }, end(body) { this.body = body } }
    route.handler({ method }, response)
    return response
  }
  assert.equal(request('GET', 401).statusCode, 401)
  assert.equal(request('POST').statusCode, 405)
  await writeFile(join(folder, expected, 'browser.js'), 'changed after startup')
  const response = request('GET')
  assert.equal(response.headers['cache-control'], 'no-store')
  const browser = join(folder, 'served.mjs')
  await writeFile(browser, response.body)
  assert.equal((await import(moduleUrl(browser))).default.id, 'dsh-nightshift')
  let shell
  runInNewContext(await read(join(folder, 'client.js')), { window: { __ModuleLoader__: { load(value) { shell = value } } } })
  assert.equal(shell.id, 'dsh-nightshift')
  assert.deepEqual([...shell.factory().inject], ['slots'])
  disposers.reverse().forEach(dispose => dispose())
  assert.deepEqual(events, [expected, 'unregistered', 'unregistered', 'closed'])
}

async function realHost() {
  const { chromium } = await import(moduleUrl(playwright))
  const options = { cwd: root, env: { ...process.env, DSH_HOME: root } }
  const args = [resolve(bin), 'web']
  execFileSync(process.execPath, [...args, '--dump-config'], { ...options, stdio: 'ignore' })
  const profile = join(root, 'profiles', 'web')
  const folder = join(profile, 'node_modules', plugin.name)
  if (tarball) {
    await mkdir(folder, { recursive: true })
    execFileSync('tar', ['-xzf', '-', '--strip-components=1'], { cwd: folder, input: await readFile(tarball) })
  } else await fixture(folder)
  const manifest = join(profile, 'package.json')
  const config = JSON.parse(await read(manifest))
  config.dsh.profile.bundles.push(plugin.name)
  config.dependencies[plugin.name] = JSON.parse(await read(join(folder, 'package.json'))).version
  await writeFile(manifest, JSON.stringify(config))
  const host = spawn(process.execPath, [...args, '--no-open', '--host', '127.0.0.1', '--port', '0'], options)
  const closed = once(host, 'close')
  let logs = '', browser, timer
  try {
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
    browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'msedge', headless: true })
    const page = await browser.newPage()
    page.on('pageerror', err => console.error(err.message))
    page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text().slice(0, 400)) })
    const response = page.waitForResponse(res => new URL(res.url()).pathname.endsWith('/api/nightshift/browser.mjs'), { timeout: 15000 })
    const [module] = await Promise.all([response, page.goto(url)])
    assert.equal(module.status(), 200)
    await page.getByText('夜班', { exact: true }).first().waitFor({ state: 'attached', timeout: 10000 })
    assert.equal(await page.evaluate(async () => (await fetch('/api/nightshift/overview')).status), 200)
    if (process.env.NIGHTSHIFT_TEST_TEAM) {
      const team = new URL(process.env.NIGHTSHIFT_TEST_TEAM)
      assert.equal(team.hostname, '127.0.0.1')
      const result = await page.evaluate(async url => {
        const call = async (path, body) => (await fetch('/api/nightshift/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()
        const connected = await call('team', { action: 'configure', url, user: 'pilot' })
        if (!connected.ok) throw Error(connected.error)
        return call('version', {})
      }, team.origin)
      assert.equal(result.data?.state, '已是最新', JSON.stringify(result))
      assert.equal(result.data.development, false)
      assert.equal(result.data.reportError, '')
      console.log('Connected and manually checked', result.data.version)
    }
    console.log('Isolated DSH: browser module, sidebar and backend OK')
  } catch (error) {
    console.error(logs.replace(/token=\S+/g, 'token=REDACTED').slice(-2200))
    throw error
  } finally {
    clearTimeout(timer)
    await browser?.close()
    host.kill()
    await closed
  }
}

try {
  await check(false)
  await check(true)
  console.log('Loader: selection, import fallback, pinned browser, authorization and disposal OK')
  if (bin) await realHost()
} finally {
  assert.ok(basename(root).startsWith('nightshift-loader-'))
  await rm(root, { recursive: true, force: true, maxRetries: 4 })
}
