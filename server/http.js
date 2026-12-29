import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { writeAtomic } from '../lib/atomic.js'
import { fail } from '../lib/model.js'
import { serveUpdates } from './updates.js'

const version = 2
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validUser = user => typeof user === 'string' && /^[\p{L}\p{N}_.@-]{1,64}$/u.test(user)

async function membership(dir) {
  const file = path.join(dir, 'members.json')
  let state
  async function save(next) {
    await writeAtomic(file, JSON.stringify(next, null, 2) + '\n')
    state = next
  }
  try {
    state = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    await save({ version, id: randomUUID(), members: [] })
  }
  const rows = state?.members
  if (![1, version].includes(state?.version) || typeof state.id !== 'string' || !state.id || !Array.isArray(rows) ||
    !rows.every(row => validUser(row?.user)) || new Set(rows.map(row => row.user)).size !== rows.length) {
    throw new Error('团队成员文件格式错误或版本不兼容')
  }
  // Keep the service ID for pending run receipts, but discard legacy roles and hashes.
  if (state.version === 1) await save({ version, id: state.id, members: rows.map(({ user }) => ({ user })) })

  async function manage(action, user) {
    if (action === 'list') return state.members
    if (action !== 'me') throw fail('invalid-request', '未知成员操作')
    if (!state.members.some(item => item.user === user)) {
      await save({ ...state, members: [...state.members, { user }] })
    }
    return { user, serverId: state.id }
  }
  return { id: state.id, manage }
}

async function readRequest(req) {
  if (req.method !== 'POST' || req.url !== '/api/team') throw fail('not-found', '未知团队接口')
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw fail('invalid-request', '需要 JSON 请求')
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 32 * 1024 * 1024) throw fail('too-large', '请求超过 32 MiB')
    chunks.push(chunk)
  }
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw fail('invalid-request', '请求不是合法 JSON') }
  if (body?.version !== version) throw fail('version-mismatch', '团队服务协议不兼容，请更新插件或服务')
  if (typeof body.domain !== 'string' || typeof body.action !== 'string' || !body.action || !object(body.args)) {
    throw fail('invalid-request', '团队请求需要 domain、action 和对象类型的 args')
  }
  return body
}

const statuses = new Map(Object.entries({ forbidden: 403, 'identity-changed': 409, 'not-found': 404, conflict: 409,
  'version-mismatch': 409, 'too-large': 413, 'invalid-request': 400 }))

export async function teamHttp({ dir, domains, logger, updates }) {
  const members = await membership(dir)
  const queues = new Map()
  async function dispatch(req) {
    const { domain, action, args, serverId, user } = await readRequest(req)
    if (!validUser(user)) throw fail('invalid-request', '名字限 1–64 个字母、汉字、数字或 _.@-')
    if (serverId !== members.id && !(domain === 'members' && action === 'me' && serverId === undefined)) {
      throw fail('identity-changed', '团队已更换，请重新配置团队连接')
    }
    if (domain !== 'members' && !Object.hasOwn(domains, domain)) throw fail('not-found', '未知团队模块')
    // Job merges update settings; a submission claim checks the configured runner.
    // A trial can take seconds. Serialize script edits, not unrelated board reads or claims.
    const script = domain === 'custom' && (args.id === 'server.collector' || args.id === 'server.collector.previous')
    const queue = script ? 'collector' : domain === 'custom' ? 'servers' : ['settings', 'submissions'].includes(domain) ? 'ledger' : domain
    const work = (queues.get(queue) ?? Promise.resolve()).then(() => {
      if (domain === 'members') return members.manage(action, user)
      return domains[domain](action, args, user)
    })
    const clear = () => { if (queues.get(queue) === tail) queues.delete(queue) }
    const tail = work.then(clear, clear)
    queues.set(queue, tail)
    return work
  }
  const server = createServer(async (req, res) => {
    const reply = (status, payload) => {
      const json = JSON.stringify({ version, ...payload })
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(json)
    }
    try {
      if (updates && req.url?.startsWith('/updates/')) return await serveUpdates(req, res, updates)
      const result = await dispatch(req)
      reply(200, { result: result ?? null })
    } catch (error) {
      // Only explicitly tagged domain errors are public. Never send stacks or filesystem paths.
      if (typeof error?.code === 'string' && /^[a-z][a-z0-9-]*$/.test(error.code)) {
        reply(statuses.get(error.code) ?? 400, { error: { code: error.code, message: error.message } })
      } else {
        logger?.error?.('Nightwatch request failed', error?.code ?? error?.name)
        reply(500, { error: { code: 'server-error', message: '团队服务处理失败，请检查服务日志和数据目录' } })
      }
    }
  })
  // A caller can disconnect before its write completes. Keep the directory locked until then.
  server.drain = () => Promise.all(queues.values())
  return server
}
