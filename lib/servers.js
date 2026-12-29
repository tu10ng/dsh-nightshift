import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { writeAtomic } from './atomic.js'
import { fail } from './model.js'
import { resourceView } from './resource-view.js'

// The last JSON array wins, so existing collectors may still log before it.
export function parseServers(stdout, strict = false) {
  const text = String(stdout ?? '').trim()
  let list
  const lines = text.split(/\r?\n/)
  for (const candidate of [text, ...(strict ? lines.slice(-1) : lines.reverse())]) {
    try {
      const value = JSON.parse(candidate)
      if (Array.isArray(value)) { list = value; break }
    } catch { /* try the next line */ }
  }
  if (!list || list.length > 100) throw new Error('需要不超过 100 台机器的 JSON 数组')
  const seen = new Set()
  return list.map(item => {
    if (strict && typeof item?.name !== 'string') throw new Error('机器名须为文本')
    const name = String(item?.name ?? '').trim()
    // Never truncate or merge two identities into one, even on a bad sample.
    if (!name || name.length > 60 || seen.has(name)) throw new Error('机器名无效或重复')
    seen.add(name)
    const invalid = error => {
      if (strict) throw new Error(error)
      return { name, error, cards: null }
    }
    if (item.error === true || (!strict && item.error)) return { name, error: '查询失败', cards: null }
    if (strict && item.error != null && item.error !== false) return invalid('节点查询失败时须返回 error: true')
    if (!Array.isArray(item.cards)) return invalid('节点缺少 cards 数组')
    if (!item.cards.length || item.cards.length > 64) return invalid('卡数量不在 1–64 之间')
    const cards = []
    for (const card of item.cards) {
      if (typeof card?.free !== 'boolean') return invalid('卡缺少 free')
      if (strict && card.label != null && !['string', 'number'].includes(typeof card.label)) return invalid('卡号须为文本或数字')
      if (strict && card.note != null && (typeof card.note !== 'string' || card.note.trim().length > 300)) return invalid('备注须为不超过 300 字的文本')
      const label = String(card.label ?? '').trim() || String(cards.length)
      if (label.length > 20 || cards.some(other => other.label === label)) return invalid('卡号无效或重复')
      if (card.owner != null && typeof card.owner !== 'string') return invalid('使用者须为文本')
      const owner = card.owner?.trim() ?? ''
      if (owner.length > 60 || /[\r\n\0]/.test(owner)) return invalid('使用者须为不超过 60 字的单行文本')
      cards.push({ label, free: card.free, ...(owner && !card.free ? { owner } : {}), note: String(card.note ?? '').trim().slice(0, 300) })
    }
    return { name, cards, error: '' }
  })
}

// DSH only projects the shared snapshot. No local or team-provided command is
// executed here. Keep the pre-upgrade display preference, scoped going forward.
export function createServers({ dir, client, personal, logger }) {
  const file = path.join(dir, 'servers.json')
  let local = {}
  let writing = Promise.resolve()
  async function load() {
    try {
      const data = JSON.parse(await readFile(file, 'utf8'))
      if (data && typeof data === 'object' && !Array.isArray(data)) local = data
    } catch (error) {
      if (error.code !== 'ENOENT') logger?.warn?.('无法读取服务器显示偏好')
    }
  }
  function hidden(id) {
    const names = local.hiddenByConnection?.[id] ?? local.hidden
    return Array.isArray(names) ? names : []
  }
  async function read({ force = false, at, until } = {}) {
    const { user, connectionId, configured } = client.view()
    if (!configured) return { configured: false, user, connectionId, stale: true, servers: [], claims: [], error: '请先在知识库连接团队服务' }
    // Live team text, not the run's frozen knowledge or a personally expanded copy.
    const [snapshot, notices] = await Promise.all([
      client.call('servers', 'read', { force, at, until }, connectionId),
      client.call('knowledge', 'page', { id: '服务器注意事项' }, connectionId)
        .then(page => ({ body: page.body }))
        .catch(error => {
          if (error.code === 'identity-changed') throw error
          return error.code === 'unknown-entry' ? {} : { error: '服务器注意事项读取失败，请刷新核实' }
        }),
    ])
    return resourceView({ ...snapshot, notices, user, connectionId }, hidden(connectionId))
  }
  function setHidden({ name, hidden: hide, connectionId }) {
    const work = writing.then(async () => {
      if (!connectionId || connectionId !== client.view().connectionId) throw fail('identity-changed', '团队已切换，请刷新')
      if (typeof name !== 'string' || !name.trim() || name.length > 60 || typeof hide !== 'boolean') throw fail('invalid-request', '请指定机器和显示状态')
      const names = new Set(hidden(connectionId))
      if (hide) names.add(name)
      else names.delete(name)
      const next = { ...local, hiddenByConnection: { ...local.hiddenByConnection, [connectionId]: [...names] } }
      await writeAtomic(file, JSON.stringify(next, null, 2) + '\n')
      local = next
      return {}
    })
    writing = work.catch(() => {})
    return work
  }
  async function claim({ connectionId, ...args }) {
    personal?.refuseLeaks(args.purpose)
    if (Array.isArray(args.resources)) {
      for (const item of args.resources) {
        personal?.refuseLeaks(item?.machine, item?.role)
        if (Array.isArray(item?.cards)) for (const label of item.cards) personal?.refuseLeaks(label)
      }
    }
    return client.call('servers', 'claim', args, connectionId)
  }
  const release = ({ id, connectionId, serviceOnly }) => client.call('servers', serviceOnly ? 'retract' : 'release', { id }, connectionId)
  const history = ({ machine, user, offset, connectionId }) => client.call('servers', 'history', { machine, user, offset }, connectionId)
  const layout = ({ connectionId, layoutVersion, positions }) => client.call('servers', 'layout', { layoutVersion, positions }, connectionId)
  function links({ connectionId, linksVersion, add, remove }) {
    if (!connectionId) throw fail('invalid-request', '请先获取服务器连接标识')
    for (const list of [add, remove]) if (Array.isArray(list)) {
      for (const item of list) personal?.refuseLeaks(item?.from, item?.to, item?.label)
    }
    return client.call('servers', 'links', { linksVersion, add, remove }, connectionId)
  }
  async function custom(action, { connectionId, ...args }) {
    if (action === 'save') {
      if (!connectionId) throw fail('invalid-request', '请先读取自定义项')
      personal?.refuseLeaks(args.content)
    }
    const expected = connectionId ?? client.view().connectionId
    const result = await client.call('custom', action, args, expected)
    return action === 'read' ? { ...result, connectionId: expected } : result
  }
  return { load, read, claim, release, history, setHidden, layout, links, custom }
}
