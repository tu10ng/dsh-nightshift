import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { renameRetry } from './atomic.js'
import { fail } from './model.js'

const version = 2
const blank = () => ({ url: '', user: '', serverId: '' })
const connectionId = config => config.serverId && createHash('sha256')
  .update(JSON.stringify([config.url, config.serverId, config.user])).digest('hex')
const changed = () => fail('identity-changed', '团队连接已变更，请重新读取团队数据后操作')

function normalizeUrl(value) {
  let url
  try { url = new URL(value) } catch { throw fail('invalid-request', '请输入有效的团队服务地址') }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw fail('invalid-request', '团队服务地址只支持 HTTP(S)，不能包含凭证、查询参数或片段')
  }
  return url.href.replace(/\/+$/, '')
}

// All RPCs are POSTs. A reset can mean the reply, not the request, was lost.
// Only replay known reads and records deduplicated by id + content.
const replayable = new Set([
  'ledger.snapshot', 'ledger.changes', 'ledger.jobVersion', 'ledger.readRun', 'ledger.record',
  'knowledge.list', 'knowledge.search', 'knowledge.read', 'knowledge.page', 'knowledge.usage',
  'knowledge.links', 'knowledge.context', 'knowledge.snapshot', 'settings.read', 'submissions.list', 'submissions.history', 'submissions.submitOrder',
  'servers.read', 'servers.history', 'servers.environmentHistory', 'servers.environmentRead',
])
// Separate from editable connection settings; never forward credentials to a different endpoint.
async function customHeaders(dir, target) {
  let entry
  try { entry = JSON.parse((await readFile(path.join(dir, 'custom-access.json'), 'utf8')).replace(/^\uFEFF/, '')) }
  catch (error) {
    if (error.code === 'ENOENT') return {}
    throw fail('invalid-request', '本机自定义维护凭证读取失败')
  }
  if (entry?.url !== target.url || entry.user !== target.user) return {}
  const url = new URL(target.url)
  if (url.protocol !== 'https:' && !['127.0.0.1', '[::1]'].includes(url.hostname)) return {}
  if (typeof entry.token !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.token)) throw fail('invalid-request', '本机自定义维护凭证格式无效')
  return { authorization: `Bearer ${entry.token}` }
}

async function request(config, domain, action, args, stillConnected = () => true, headers = {}) {
  if (!config.url || !config.user) throw fail('not-configured', '尚未配置团队服务，请先在夜班设置中连接')
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw fail('invalid-request', '团队请求 args 必须是对象')
  const body = JSON.stringify({ version, domain, action, args, serverId: config.serverId || undefined, user: config.user || undefined })
  let response, data
  const signal = AbortSignal.timeout(60_000)
  const retryUntil = Date.now() + 12_000
  for (let delay = 250; ; delay = Math.min(delay * 2, 1500)) {
    if (!stillConnected()) throw changed()
    try {
      response = await fetch(`${config.url}/api/team`, {
        method: 'POST', redirect: 'error', signal, body,
        headers: { 'content-type': 'application/json', ...headers },
      })
      data = await response.json()
      break
    } catch (error) {
      const code = error.cause?.code
      const refused = code === 'ECONNREFUSED' || (error.cause?.errors?.length && error.cause.errors.every(e => e.code === 'ECONNREFUSED'))
      const lost = ['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(code)
      if (signal.aborted || Date.now() + delay > retryUntil || !(refused || (lost && replayable.has(`${domain}.${action}`)))) {
        throw fail('team-unavailable', '无法连接团队服务或响应格式错误，请检查地址和服务状态；写入结果未知，请先核对再重试')
      }
      await wait(delay)
    }
  }
  if (data?.version !== version) throw fail('version-mismatch', '团队服务协议不兼容，请更新插件或服务')
  if (!response.ok || data.error) {
    const message = String(data.error?.message || '团队请求失败')
    throw fail(data.error?.code || 'team-error', message)
  }
  if (!Object.hasOwn(data, 'result')) throw fail('team-error', '团队服务没有返回结果')
  return data.result
}

export async function createTeamClient({ dir, logger }) {
  const file = path.join(dir, 'team-connection.json')
  let config = blank()
  let disconnected = false
  const listeners = new Set()
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'))
    if (saved.url) {
      if (![1, version].includes(saved.version) || !saved.user || !saved.serverId) throw new Error('invalid connection')
      config = { url: normalizeUrl(saved.url), user: saved.user, serverId: saved.serverId }
      if (saved.version === 1) await persist(config)
    }
  } catch (error) {
    if (error.code !== 'ENOENT') logger?.warn?.('无法读取本机团队连接，请重新配置')
  }

  function describe(target, denied = false) {
    return { configured: Boolean(target.url), url: target.url, user: denied ? '' : target.user,
      connectionId: connectionId(target) }
  }
  function view() { return describe(config, disconnected) }
  function publish(next, denied = false) {
    const before = view()
    config = next
    disconnected = denied
    const after = view()
    if (Object.keys(after).some(key => after[key] !== before[key])) {
      for (const listener of listeners) {
        try { listener(after, before) } catch { logger?.warn?.('团队连接变化通知失败') }
      }
    }
    return after
  }
  async function call(domain, action, args = {}, expectedId) {
    const target = config
    if (expectedId !== undefined && (!expectedId || expectedId !== connectionId(target))) throw changed()
    try {
      const headers = domain === 'custom' && action !== 'list' ? await customHeaders(dir, target) : {}
      const result = await request(target, domain, action, args, () => target === config || connectionId(target) === connectionId(config), headers)
      if (target !== config && connectionId(target) !== connectionId(config)) throw changed()
      return result
    } catch (error) {
      if (target === config && error.code === 'identity-changed') publish(target, true)
      throw error
    }
  }
  async function identify(target) {
    const me = await request(target, 'members', 'me', {})
    if (me?.user !== target.user || !me.serverId) throw fail('team-error', '无效的团队身份')
    return { url: target.url, serverId: me.serverId, user: me.user }
  }
  async function check() {
    const target = config
    try {
      const next = await identify(target)
      if (target !== config && connectionId(target) !== connectionId(config)) throw changed()
      return publish(next)
    } catch (error) {
      if (target === config && error.code === 'identity-changed') publish(target, true)
      throw error
    }
  }
  async function save({ url, user }, validate) {
    url = String(url ?? '').trim()
    user = String(user ?? '').trim()
    let next = blank()
    if (url || user) {
      if (!user) throw fail('invalid-request', '请输入你的名字')
      url = normalizeUrl(url)
      // Don't register a new name when a running plan prevents switching.
      if (url !== config.url || user !== config.user) validate?.(describe({ url, user }))
      next = await identify({ url, user })
    }
    await persist(next, validate)
    return publish(next)
  }
  async function persist(next, validate) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, JSON.stringify({ version, ...next }) + '\n', { mode: 0o600, flag: 'wx' })
      validate?.(describe(next))
      await renameRetry(tmp, file)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }
  let writing = Promise.resolve()
  function configure(input, validate) {
    const work = writing.then(() => save(input, validate))
    writing = work.catch(() => {})
    return work
  }
  function onChange(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  return { call, view, configure, check, onChange }
}
