import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'

// Only the manager can select artifacts. No upload, path parameters or management verbs here.
export async function serveUpdates(req, res, updates) {
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  const end = (status, body) => { res.writeHead(status); res.end(body) }
  if (req.method === 'GET') {
    if (req.url === '/updates/health') {
      res.setHeader('content-type', 'application/json')
      return end(200, JSON.stringify({ version: updates.version }))
    }
    const file = new Map([['/updates/plugin.tgz', updates.plugin], ['/updates/runtime.gz', updates.runtime], ['/updates/release.json', updates.manifest]]).get(req.url)
    if (!file) return end(404)
    if (file === updates.plugin) res.setHeader('content-disposition', 'attachment; filename="nightshift.tgz"')
    res.setHeader('content-type', file === updates.manifest ? 'application/json' : 'application/octet-stream')
    await pipeline(createReadStream(file), res).catch(() => res.destroy())
    return
  }
  if (req.method !== 'POST' || req.url !== '/updates/report' || req.headers['content-type'] !== 'application/json') return end(404)
  const chunks = []
  let length = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > 2048) return end(413)
    chunks.push(chunk)
  }
  let data
  try { data = JSON.parse(Buffer.concat(chunks)) } catch { return end(400) }
  const { id, user, version, target, state, busy } = data ?? {}
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || ![user, version, target, state].every(s => typeof s === 'string' && s.length <= 64)) return end(400)
  updates.report({ id, user, version, target, state, busy: busy === true, seen: Date.now() })
  end(204)
}
