import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { writeAtomic } from '../lib/atomic.js'
import { fail } from '../lib/model.js'

const version = 1
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const digest = token => createHash('sha256').update(token).digest('hex')
const validUser = user => typeof user === 'string' && /^[\p{L}\p{N}_.@-]{1,64}$/u.test(user)
const validRole = role => role === 'admin' || role === 'member'
const denied = () => fail('forbidden', '只有团队管理员可以进行此操作')
const unauthorized = () => fail('unauthorized', '团队令牌无效或已撤销，请重新配置')

function tokenHash(token) {
  if (typeof token !== 'string' || !/^[!-~]{24,256}$/.test(token)) {
    throw fail('invalid-request', '团队令牌应为 24–256 个非空白的可打印 ASCII 字符，请使用随机生成的令牌')
  }
  return digest(token)
}

async function membership(dir, adminToken) {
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
    if (!adminToken) throw new Error('首次启动请设置 NIGHTWATCH_ADMIN_TOKEN')
    await save({ version, id: randomUUID(), members: [{ user: 'admin', role: 'admin', hash: tokenHash(adminToken) }] })
  }
  const rows = state?.members
  if (state?.version !== version || typeof state.id !== 'string' || !state.id || !Array.isArray(rows) ||
    !rows.every(row => validUser(row?.user) && validRole(row.role) && /^[a-f0-9]{64}$/.test(row.hash)) ||
    !rows.some(row => row.role === 'admin') || new Set(rows.map(row => row.user)).size !== rows.length ||
    new Set(rows.map(row => row.hash)).size !== rows.length) throw new Error('团队成员文件格式错误或版本不兼容')

  function authenticate(header) {
    const match = /^Bearer ([!-~]{24,256})$/i.exec(header ?? '')
    if (!match) throw unauthorized()
    const hash = digest(match[1])
    const row = state.members.find(item => item.hash === hash)
    if (!row) throw unauthorized()
    return { user: row.user, role: row.role, serverId: state.id }
  }

  async function manage(action, args, actor) {
    if (action === 'me') return actor
    if (actor.role !== 'admin') throw denied()
    const list = () => state.members.map(({ user, role }) => ({ user, role }))
    if (action === 'list') return list()
    if (!['add', 'update', 'remove'].includes(action)) throw fail('invalid-request', '未知成员操作')
    const { user } = args
    if (!validUser(user)) throw fail('invalid-request', '用户名限 1–64 个字母、汉字、数字或 _.@-')
    const old = state.members.find(item => item.user === user)
    if (action === 'add' && old) throw fail('conflict', '该用户已存在')
    if (action !== 'add' && !old) throw fail('not-found', '该用户不存在')
    const members = state.members.filter(item => item.user !== user)
    if (action === 'remove') {
      if (user === actor.user) throw fail('invalid-request', '不能移除自己')
    } else {
      const role = args.role ?? old?.role ?? 'member'
      if (!validRole(role)) throw fail('invalid-request', '角色只能为 admin 或 member')
      if (user === actor.user && role !== 'admin') throw fail('invalid-request', '不能取消自己的管理权限')
      const hash = old && args.token === undefined ? old.hash : tokenHash(args.token)
      if (members.some(item => item.hash === hash)) throw fail('conflict', '令牌已被使用，请换一个随机令牌')
      members.push({ user, role, hash })
    }
    await save({ ...state, members })
    return list()
  }
  return { authenticate, manage }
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

const statuses = new Map(Object.entries({ unauthorized: 401, forbidden: 403, 'not-found': 404, conflict: 409,
  'version-mismatch': 409, 'too-large': 413, 'invalid-request': 400 }))

export async function teamHttp({ dir, adminToken, domains, logger }) {
  const { authenticate, manage } = await membership(dir, adminToken)
  const queues = new Map()
  async function dispatch(req) {
    const header = req.headers.authorization
    authenticate(header)
    const { domain, action, args, serverId, user } = await readRequest(req)
    if (domain !== 'members' && !Object.hasOwn(domains, domain)) throw fail('not-found', '未知团队模块')
    // Authenticate again after waiting: the member may have lost access in the meantime.
    // Job merges also update the nightly roster in settings.
    const queue = domain === 'settings' ? 'ledger' : domain
    const work = (queues.get(queue) ?? Promise.resolve()).then(async () => {
      const actor = authenticate(header)
      if ((serverId !== undefined && serverId !== actor.serverId) || (user !== undefined && user !== actor.user)) {
        throw fail('identity-changed', '团队或用户已更换，请重新配置团队连接')
      }
      if (domain === 'members') return manage(action, args, actor)
      if (domain === 'settings' && action !== 'read' && actor.role !== 'admin') throw denied()
      return domains[domain](action, args, actor.user)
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
  server.drain = release => queues.size ? Promise.all(queues.values()).then(release) : release()
  return server
}
