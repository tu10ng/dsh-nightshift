import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { renameRetry } from './atomic.js'
import { fail } from './model.js'

const version = 1
const blank = () => ({ url: '', token: '', user: '', role: '', serverId: '' })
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

async function request(config, domain, action, args) {
  if (!config.url || !config.token) throw fail('not-configured', '尚未配置团队服务，请先在夜班设置中连接')
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw fail('invalid-request', '团队请求 args 必须是对象')
  const body = JSON.stringify({ version, domain, action, args, serverId: config.serverId || undefined, user: config.user || undefined })
  let response, data
  try {
    response = await fetch(`${config.url}/api/team`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000), body,
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
    })
    data = await response.json()
  } catch {
    throw fail('team-unavailable', '无法连接团队服务或响应格式错误，请检查地址和服务状态；写入结果未知，请先核对再重试')
  }
  if (data?.version !== version) throw fail('version-mismatch', '团队服务协议不兼容，请更新插件或服务')
  if (!response.ok || data.error) {
    const message = String(data.error?.message || '团队请求失败').replaceAll(config.token, '[令牌]')
    throw fail(data.error?.code || 'team-error', message)
  }
  if (!Object.hasOwn(data, 'result')) throw fail('team-error', '团队服务没有返回结果')
  return data.result
}

export async function createTeamClient({ dir, logger }) {
  const file = path.join(dir, 'team-connection.json')
  let config = blank()
  let revoked = false
  const listeners = new Set()
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'))
    if (saved.url) {
      if (saved.version !== version || !saved.user || !saved.serverId || !saved.token) throw new Error('invalid connection')
      config = { ...saved, url: normalizeUrl(saved.url) }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') logger?.warn?.('无法读取本机团队连接，请重新配置')
  }

  function describe(target, denied = false) {
    return { configured: Boolean(target.url), url: target.url, user: denied ? '' : target.user,
      role: denied ? '' : target.role, connectionId: connectionId(target) }
  }
  function view() { return describe(config, revoked) }
  function publish(next, denied = false) {
    const before = view()
    config = next
    revoked = denied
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
      const result = await request(target, domain, action, args)
      if (target !== config && connectionId(target) !== connectionId(config)) throw changed()
      return result
    } catch (error) {
      if (target === config && ['unauthorized', 'identity-changed'].includes(error.code)) publish(target, true)
      throw error
    }
  }
  async function identify(target) {
    const me = await request(target, 'members', 'me', {})
    if (!me?.user || !me.serverId || !['member', 'admin'].includes(me.role)) throw fail('team-error', '无效的团队身份')
    return { url: target.url, token: target.token, serverId: me.serverId, user: me.user, role: me.role }
  }
  async function check() {
    const target = config
    try {
      const next = await identify(target)
      if (target !== config && (connectionId(target) !== connectionId(config) || target.token !== config.token)) throw changed()
      return publish(next)
    } catch (error) {
      if (target === config && ['unauthorized', 'identity-changed'].includes(error.code)) publish(target, true)
      throw error
    }
  }
  async function save({ url, token }, validate) {
    url = String(url ?? '').trim()
    token = String(token ?? '').trim()
    let next = blank()
    if (url || token) {
      url = normalizeUrl(url)
      if (!token && url === config.url) next = await identify(config)
      else {
        if (!/^[!-~]{24,256}$/.test(token)) throw fail('invalid-request', '请输入该团队的有效令牌（24–256 个可打印 ASCII 字符，不含空格）')
        next = await identify({ url, token })
      }
    }
    // This file is local-only and contains a bearer credential. Restrict permissions before rename.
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
    return publish(next)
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
