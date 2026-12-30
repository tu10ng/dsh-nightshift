import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { chmod, readFile, rm } from 'node:fs/promises'
import path from 'node:path'

import { writeAtomic } from './atomic.js'
import { applyEdits, cleanId, cleanScriptName, createKnowledgeStore, isScript, readScriptFile, splitScript } from './knowledge-store.js'
import { knowledgeLinks, sourceFields, verifySource } from './knowledge-links.js'
import { fail } from './model.js'
import { namesIn } from './personal.js'

function pageOf(record) {
  if (!record) return record
  const source = record.changes.find(item => item.at === record.updatedAt)?.source
  if (source) record = { ...record, source }
  if (!record.script) return record
  const parts = splitScript(record.body)
  return { ...record, body: parts?.notes ?? '', code: parts?.code ?? '' }
}

// Only expose data operations. In particular, never pass an RPC argument to
// store.save (which can open local files), or write runnable scripts here.
export async function knowledgeDomain({ dir, logger, ledger }) {
  const store = createKnowledgeStore({ dir: path.join(dir, 'knowledge'), logger, materialize: false })
  return async (action, args, user) => {
    if (args.file !== undefined) throw fail('invalid-request', '服务端不接受本地文件路径')
    switch (action) {
      case 'list': return store.list({ query: args.query })
      case 'search': return store.search(args.query)
      case 'read': return store.read(args.id, { version: args.version })
      case 'page': return pageOf(await store.read(args.id, { version: args.version }))
      case 'usage': return store.usage()
      case 'links': return knowledgeLinks(cleanId(args.id), await store.sync.readAll(), (await ledger('snapshot', {})).data)
      case 'change': {
        if (args.source !== undefined && args.action !== 'save') throw fail('invalid-request', '仅保存知识时可指定执行来源')
        const source = args.source === undefined ? undefined : await verifySource(args.source, ledger)
        return pageOf(await store.change({ ...args, source }, user))
      }
      case 'context': return (await store.sync.readAll()).map(({ id, title, description, pinned, script, body, updatedAt }) => ({
        id, title, description, pinned, script, updatedAt, ...(pinned || script ? { body } : {}),
      }))
      case 'snapshot': return store.sync.readAll()
      default: throw fail('invalid-request', '未知知识库操作')
    }
  }
}

const digest = key => createHash('sha256').update(String(key)).digest('hex')
const plain = { fill: text => text, restore: text => text, refuseLeaks() {} }

export function createTeamKnowledge({ client, dir, personal = plain, logger }) {
  const root = path.resolve(dir)
  const listeners = new Set()
  const snapshots = new Map()
  const versions = new Map()
  const agents = new AsyncLocalStorage()
  const versionKey = id => JSON.stringify([connection(), agents.getStore(), cleanId(id)])
  function remember(id, version) {
    const key = versionKey(id)
    versions.delete(key)
    if (versions.size >= 10000) versions.delete(versions.keys().next().value)
    versions.set(key, version)
  }
  const connection = () => client.view?.().connectionId ?? ''
  const folder = (team, key) => path.join(root, digest(team), key == null ? 'current' : digest(key))
  let cache = null
  let generation = 0
  let queue = Promise.resolve()

  function scope() {
    const team = connection()
    const epoch = generation
    function check() {
      if (epoch !== generation || team !== connection()) throw fail('invalid-state', '团队已切换，请重新读取')
    }
    async function call(action, args = {}) {
      check()
      if (action !== 'change') personal.refuseLeaks(args.query, args.id)
      const result = await client.call('knowledge', action, args, team || undefined)
      check()
      return result
    }
    return { team, call, check }
  }

  function serial(fn) {
    const current = scope()
    const run = queue.then(() => { current.check(); return fn(current) })
    queue = run.catch(() => undefined)
    return run
  }

  function withFile(record, base) {
    if (!record?.script) return record
    const id = cleanId(record.id)
    const name = cleanScriptName(record.title)
    if (!isScript(id)) throw fail('invalid-request', '脚本路径必须位于 scripts/ 下')
    const file = path.join(base, ...id.split('/').slice(0, -1), name).split(path.sep).join('/')
    return { ...record, file }
  }

  async function materialize(record, base) {
    if (!record?.script) return record
    const local = withFile(record, base)
    const code = splitScript(record.body)?.code
    if (!code?.trim()) throw fail('invalid-state', `脚本「${record.id}」没有源码`)
    const text = personal.fill(code)
    await writeAtomic(local.file, /\.(bat|cmd)$/i.test(record.title) ? text.replace(/\n/g, '\r\n') : text)
    await chmod(local.file, 0o700).catch(() => undefined)
    return local
  }

  async function index(records, base) {
    const items = new Map()
    for (const record of records) items.set(record.id, await materialize(record, base))
    const store = createKnowledgeStore({ dir: base, personal, logger, snapshot: items })
    await store.refresh()
    return store
  }

  async function refreshWith({ call, team, check }) {
    const records = await call('context')
    const base = folder(team)
    const store = await index(records, base)
    check()
    // Only remove previously managed scripts, never a caller-supplied path.
    const manifest = path.join(base, 'scripts.json')
    const scripts = records.filter(record => record.script).map(({ id, title }) => ({ id, title, script: true }))
    const live = new Set(scripts.map(item => withFile(item, base).file.toLowerCase()))
    let previous = []
    try { previous = JSON.parse(await readFile(manifest, 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    for (const { id, title } of previous) {
      const { file } = withFile({ id, title, script: true }, base)
      if (!live.has(file.toLowerCase())) await rm(file, { force: true })
    }
    await writeAtomic(manifest, JSON.stringify(scripts))
    check()
    cache = { team, store }
  }

  function read(id, { version } = {}) {
    return serial(async ({ call, team }) => {
      const record = await call('read', { id, version })
      if (version) return record
      remember(record.id, record.updatedAt)
      return materialize(record, folder(team))
    })
  }

  async function write(current, input) {
    if (input.connectionId !== undefined && input.connectionId !== current.team) throw fail('invalid-state', '团队已切换，请重新读取')
    const { action, entry, path, title, description, body, code, version, expected } = input
    const fields = { action, entry, path, title, description, body, code, version, expected }
    for (const value of Object.values(fields)) {
      if (value !== undefined && value !== null && typeof value !== 'string' && typeof value !== 'boolean') throw fail('invalid-request', '知识库参数格式错误')
    }
    personal.refuseLeaks(...Object.values(fields))
    if (input.source !== undefined) {
      fields.source = sourceFields(input.source)
      personal.refuseLeaks(...Object.values(fields.source))
    }
    const saved = await current.call('change', fields)
    if (entry) versions.delete(versionKey(entry))
    if (saved) remember(saved.id, saved.updatedAt)
    await refreshWith(current)
    for (const listener of listeners) listener(action)
    return withFile(saved, folder(current.team))
  }

  // Router edits refer to the text seen with personal values filled. Rebuild
  // the raw body locally; neither the original edits nor the file path travels.
  function mutate(input, action) {
    return serial(async current => {
      const { entry, edits } = input
      const expected = input.expected ?? (entry ? versions.get(versionKey(entry)) : undefined)
      const before = entry ? await current.call('read', { id: entry }) : null
      if (action === 'delete') {
        await write(current, { action, entry, expected: expected ?? before.updatedAt })
        return before
      }
      let { path, title, body, description } = input
      if (edits != null) {
        if (!before || body !== undefined) throw fail('invalid-request', 'edits 只能用于已有条目，且不能和 body 同时提供')
        const names = namesIn(before.body)
        body = applyEdits(before.body, edits, text => personal.restore(text, names))
      }
      const file = input.file ? await readScriptFile(input.file) : null
      if (file && !before) path ??= `scripts/${file.name}`
      const script = before?.script ?? isScript(String(path))
      if (file && !script) throw fail('invalid-request', '脚本放在 scripts/ 下')
      let code
      if (script) {
        // A replacement body is Markdown documentation. Only edits operate on
        // the combined view; a fenced example in the notes is not new source.
        const parts = edits != null || (!before && !file) ? splitScript(body) : null
        if (edits != null && !parts) throw fail('invalid-request', '脚本编辑后缺少源码，请检查代码块')
        if (parts) body = parts.notes
        code = file ? personal.restore(file.code, namesIn(splitScript(before?.body)?.code)) : parts?.code
      }
      return write(current, { action, entry, path, title, description, body, code, source: input.source, expected: expected ?? before?.updatedAt })
    })
  }

  function snapshot(key, { resume = false } = {}) {
    return serial(async ({ team, call, check }) => {
      const base = folder(team, key)
      if (snapshots.has(base)) return snapshots.get(base)
      const file = path.join(base, 'snapshot.json')
      let records
      try {
        records = JSON.parse(await readFile(file, 'utf8'))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        if (resume) throw fail('unavailable', '本轮知识快照已丢失，不会自动换用最新知识')
        records = await call('snapshot')
        await writeAtomic(file, JSON.stringify(records))
      }
      const { read, list, search, memory } = await index(records, base)
      check()
      const frozen = { read, list, search, memory }
      snapshots.set(base, frozen)
      return frozen
    })
  }

  return {
    get dir() { return folder(connection()) },
    withAgent: (agentId, callback) => agents.run(agentId, callback),
    close: () => agents.disable(),
    read,
    page: (id, version) => scope().call('page', { id, version }),
    links: id => scope().call('links', { id }),
    change: input => serial(current => write(current, input)),
    save: input => mutate(input, 'save'),
    remove: (entry) => mutate({ entry }, 'delete'),
    async list({ query } = {}) {
      const { call, team } = scope()
      return (await call('list', { query })).map(item => withFile(item, folder(team)))
    },
    async search(query) {
      const { call, team } = scope()
      return (await call('search', { query })).map(item => withFile(item, folder(team)))
    },
    usage: () => scope().call('usage'),
    refresh: () => serial(refreshWith),
    refill: apply => serial(async current => { await apply?.(); await refreshWith(current) }),
    memory: () => cache?.team === connection() ? cache.store.memory() : { pinned: [], catalog: [], scripts: [] },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    snapshot,
    forRun: key => snapshots.get(folder(connection(), key)) ?? null,
    release: key => serial(async ({ team }) => {
      const base = folder(team, key)
      snapshots.delete(base)
      await rm(base, { recursive: true, force: true })
    }),
    clear() { generation++; cache = null; versions.clear(); snapshots.clear() },
  }
}
