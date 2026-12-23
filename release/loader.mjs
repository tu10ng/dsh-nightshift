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
  const browser = Buffer.from(script.replace(registration, 'export default '))
  const backend = await import(pathToFileURL(join(release.dir, 'backend.mjs')).href)
  if (backend.VERSION !== release.version || typeof backend.apply !== 'function') {
    throw new Error(`夜班后端安装包与版本 ${release.version} 不匹配`)
  }
  return { backend, browser, release }
}

// Resolve only once per process. A later download must not switch the browser
// code independently of the backend, even on a full page refresh.
const selected = await selectRelease()
const { backend, browser, release } = await load(selected).catch(error => {
  if (!selected.fallback) throw error
  console.warn(`dsh-nightshift: ${selected.version} 加载失败，使用内置版本 ${selected.fallback.version}`, error)
  return load(selected.fallback)
})
export const { name, inject, VERSION } = backend

export async function apply(ctx, config) {
  await backend.apply(ctx, config, release.status)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/nightshift/browser.mjs',
    handler(request, response) {
      response.setHeader('cache-control', 'no-store')
      response.setHeader('x-content-type-options', 'nosniff')
      const rejected = ctx.connection.requestRejection?.(request)
      if (rejected) {
        response.statusCode = typeof rejected === 'number' ? rejected : 403
        return response.end()
      }
      if (request.method !== 'GET') {
        response.statusCode = 405
        response.setHeader('allow', 'GET')
        return response.end()
      }
      response.setHeader('content-type', 'text/javascript; charset=utf-8')
      response.end(browser)
    },
  }), 'nightshift: browser module')
  ctx.effect(() => release.start(ctx), 'nightshift: updates')
}
