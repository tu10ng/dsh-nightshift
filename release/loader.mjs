import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { selectRelease } from './selection.mjs'

async function load(release) {
  // DSH already registered the stable client factory. Expose the selected
  // registration as an ES module instead of registering its id a second time.
  const script = await readFile(join(release.dir, 'browser.js'), 'utf8')
  const registration = /^window\.__ModuleLoader__\.load(?=\(\{ id: 'dsh-nightshift', factory\(require\) \{)/m
  if (!registration.test(script)) throw new Error('夜班前端安装包格式不兼容')
  const browser = script.replace(registration, 'export default ')
  const backend = await import(pathToFileURL(join(release.dir, 'backend.mjs')).href)
  if (backend.VERSION !== release.version || typeof backend.apply !== 'function') {
    throw new Error(`夜班后端安装包与版本 ${release.version} 不匹配`)
  }
  return { backend, browser, release }
}

const selected = await selectRelease({ boot: true })
const initial = await load(selected).catch(error => {
  if (!selected.fallback) throw error
  console.warn(`dsh-nightshift: ${selected.version} 加载失败，使用内置版本 ${selected.fallback.version}`, error)
  return load(selected.fallback)
})
export const { name, inject, VERSION } = initial.backend

async function failureReport(request, generation) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') return false
  let body = ''
  for await (const chunk of request) {
    body += chunk
    if (body.length > 512) return false
  }
  const report = JSON.parse(body)
  return report?.generation === generation && report.error === true
}

export async function apply(ctx, config) {
  let current, previous, rejected, closed = false, switching = false
  async function mount(build, failure) {
    const { backend, release } = build
    const status = { installed: release.status.installed, hot: true, previewCapable: true, failure }
    const fiber = ctx.plugin({ name: 'nightshift-runtime', inject: backend.inject,
      async apply(child) {
        await backend.apply(child, config, status)
      },
    })
    try {
      await fiber.await()
      if (typeof status.busy !== 'function') throw new Error('业务插件未就绪或不支持热更新')
      return { build, fiber, status, generation: randomUUID() }
    } catch (error) {
      await fiber.dispose()
      throw error
    }
  }
  try { current = await mount(initial) }
  catch (error) {
    if (!initial.release.fallback) throw error
    ctx.logger.warn(`夜班启动失败，恢复内置版本：${error.message}`)
    current = await mount(await load(initial.release.fallback), { version: VERSION, message: error.message })
  }

  // Keep the last working code, never its disposed context. A failed release
  // stays quarantined until the team points to a different version.
  async function tick() {
    const { status, build, generation } = current
    const rollback = rejected === generation && previous
    const target = rollback ? previous.release.version : status.ready
    if (!target) return
    if (status.failure?.version !== target) status.failure = null
    if (target === build.release.version || status.failure || status.busy()) return
    let next
    try {
      if (rollback) next = previous
      else {
        const release = await selectRelease({ target })
        if (!release) return
        next = await load(release)
      }
      if (next.backend.HOT_UPDATE !== 1) throw new Error('目标版本不支持热切换，请使用对应的引导包')
    } catch (error) {
      status.failure = { version: target, message: error.message }
      ctx.logger.warn(`夜班保留当前版本：${error.message}`)
      return
    }
    if (closed || (!rollback && target !== status.ready) || status.busy()) return
    switching = true
    try {
      await current.fiber.dispose()
      if (closed) return
      try {
        current = await mount(next, rollback ? { version: build.release.version, message: '前端加载失败，已恢复上一版' } : null)
        previous = rollback ? null : build
      } catch (error) {
        if (closed) return
        ctx.logger.warn(`夜班 ${target} 挂载失败，恢复 ${build.release.version}：${error.message}`)
        current = await mount(build, { version: target, message: error.message })
      }
    } finally { switching = false }
  }
  ctx.effect(() => {
    let timer
    async function run() {
      try { await tick() } catch (error) { ctx.logger.warn(`夜班切换失败：${error.message}`) }
      if (!closed) timer = setTimeout(run, 1000).unref()
    }
    timer = setTimeout(run, 1000).unref()
    return () => { closed = true; clearTimeout(timer) }
  }, 'nightshift: update supervisor')

  for (const path of ['live', 'browser.mjs']) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact', path: `/api/nightshift/${path}`,
      async handler(request, response) {
        response.setHeader('cache-control', 'no-store')
        response.setHeader('x-content-type-options', 'nosniff')
        const end = code => { response.statusCode = code; response.end() }
        const denied = ctx.connection.requestRejection?.(request)
        if (denied) return end(typeof denied === 'number' ? denied : 403)
        if (switching) return end(503)
        const { build, generation } = current
        if (path === 'live' && request.method === 'POST') {
          if (!await failureReport(request, generation).catch(() => false)) return end(400)
          rejected = generation
          return end(204)
        }
        if (request.method !== 'GET') {
          response.setHeader('allow', path === 'live' ? 'GET, POST' : 'GET')
          return end(405)
        }
        if (path === 'live') {
          response.setHeader('content-type', 'application/json; charset=utf-8')
          return response.end(JSON.stringify({ version: build.release.version, generation }))
        }
        const expected = new URL(request.url, 'http://localhost').searchParams.get('generation')
        if (expected && expected !== generation) return end(409)
        response.setHeader('x-nightshift-generation', generation)
        response.setHeader('content-type', 'text/javascript; charset=utf-8')
        response.end(`export const generation = ${JSON.stringify(generation)};\n${build.browser}`)
      },
    }), `nightshift: ${path}`)
  }
}
