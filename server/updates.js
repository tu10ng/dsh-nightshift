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
  const { computer, kind } = data
  res.setHeader('x-nightshift-version', updates.version)
  const now = Date.now()
  // Old loaders still send a five-minute report. Ignore it while the same
  // installation is sending richer heartbeats, but accept it after rollback.
  const recent = updates.recent ??= new Map()
  const modern = (kind === 'release' || kind === 'development') && typeof computer === 'string' && computer.length <= 128
  const last = recent.get(id)
  if (!modern && last?.version === version && now - last.seen < 90_000) return end(204)
  const type = kind === 'development' ? '开发版' : '正式版'
  // 0.7.0 management renders only the original five columns.
  const row = { id, user: modern ? `${user} · ${computer} · ${type}` : user, member: user,
    computer: modern ? computer : '', kind: modern ? kind : 'legacy', version, target, state, busy: busy === true, seen: now,
    activity: modern && busy === true && typeof data.activity === 'string' ? data.activity.slice(0, 256) : '' }
  clearTimeout(last?.timer)
  recent.delete(id)
  if (modern) {
    // A 0.7.0 console only understands the state column. Preserve the actual
    // last-seen timestamp and busy flag on expiry; this is not a new heartbeat.
    const timer = setTimeout(() => {
      recent.delete(id)
      updates.report({ ...row, state: `离线 · ${state}` })
    }, 90_000).unref()
    recent.set(id, { seen: now, version, timer })
    if (recent.size > 1000) {
      const oldest = recent.keys().next().value
      clearTimeout(recent.get(oldest).timer)
      recent.delete(oldest)
    }
  }
  updates.report({ ...row, state: modern ? `在线 · ${state}` : state, detail: state })
  end(204)
}
