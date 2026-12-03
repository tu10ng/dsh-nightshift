import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { writeAtomic } from './atomic.js'
import { contentHash } from './knowledge-store.js'
import { fail } from './model.js'

/**
 * Lines the local knowledge base up with a shared wiki (Wiki.js 2, over its
 * GraphQL API), both ways, at set moments only: on start, before a run begins,
 * after a Router's change, and on the page's 同步. Never while a run is going
 * anywhere: a request then waits until the runs have ended.
 *
 * `.sync/state.json` in the knowledge base keeps, per entry, the content hash
 * both sides had at the last sync and the wiki's page id and updatedAt, so
 * each sync knows which side changed: only the local copy → it goes to the
 * wiki; only the wiki's → it comes here; both, differently → a conflict, the
 * wiki's copy kept in `.sync/conflicts/` and the entry left alone until someone
 * picks a side. Deleting on one side deletes on the other when the other
 * hasn't changed. The wiki's own home page is not an entry.
 *
 * `knowledge.json` next to the ledger holds `{ url, apiKey, locale }`.
 */

const TIMEOUT_MS = 15_000
const WIKI_ONLY = new Set(['home'])

function wikiClient({ url, apiKey, locale }) {
  const endpoint = `${url.replace(/\/+$/, '')}/graphql`
  async function gql(query, variables = {}) {
    let response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (cause) {
      throw fail('unavailable', `连不上 wiki（${url}）：${cause?.cause?.code ?? cause?.message ?? cause}`)
    }
    if (!response.ok) throw fail('unavailable', `wiki 返回 HTTP ${response.status}`)
    const body = await response.json().catch(() => null)
    if (!body) throw fail('unavailable', 'wiki 的回应不是 JSON')
    if (body.errors?.length) throw fail('unavailable', `wiki 报错：${body.errors[0].message}`)
    return body.data
  }
  const result = (value, what) => {
    if (!value?.responseResult?.succeeded) throw fail('unavailable', `wiki ${what}失败：${value?.responseResult?.message ?? '没有说明'}`)
    return value
  }
  return {
    async list() {
      const data = await gql('query($l:String!){pages{list(locale:$l,limit:5000){id path locale title description updatedAt}}}', { l: locale })
      return data.pages.list.filter(page => page.locale === locale)
    },
    /** A page as an entry's fields: `{ title, description, body, authorName }`. */
    async page(id) {
      const data = await gql('query($id:Int!){pages{single(id:$id){id path title description content updatedAt authorName}}}', { id })
      const { content, ...page } = data.pages.single
      return { ...page, body: content }
    },
    async changedSince(id, updatedAt) {
      const data = await gql('query($id:Int!,$d:Date!){pages{checkConflicts(id:$id,checkoutDate:$d)}}', { id, d: updatedAt })
      return data.pages.checkConflicts
    },
    async create(entry) {
      const data = await gql(`mutation($c:String!,$d:String!,$p:String!,$t:String!,$l:String!){pages{create(content:$c,description:$d,editor:"markdown",isPublished:true,isPrivate:false,locale:$l,path:$p,tags:[],title:$t){responseResult{succeeded message} page{id updatedAt}}}}`,
        { c: entry.body, d: entry.description, p: entry.id, t: entry.title, l: locale })
      return result(data.pages.create, '新建页面').page
    },
    async update(id, entry) {
      // Wiki.js 2 wants the whole page on update.
      const data = await gql(`mutation($id:Int!,$c:String!,$d:String!,$p:String!,$t:String!,$l:String!){pages{update(id:$id,content:$c,description:$d,editor:"markdown",isPublished:true,isPrivate:false,locale:$l,path:$p,tags:[],title:$t,scriptCss:"",scriptJs:""){responseResult{succeeded message} page{updatedAt}}}}`,
        { id, c: entry.body, d: entry.description, p: entry.id, t: entry.title, l: locale })
      return result(data.pages.update, '更新页面').page
    },
    async remove(id) {
      const data = await gql('mutation($id:Int!){pages{delete(id:$id){responseResult{succeeded message}}}}', { id })
      result(data.pages.delete, '删除页面')
    },
  }
}

export function createKnowledgeSync({ knowledge, configFile, busy, logger }) {
  const stateFile = path.join(knowledge.dir, '.sync', 'state.json')
  const conflictFile = id => path.join(knowledge.dir, '.sync', 'conflicts', ...id.split('/')) + '.md'
  let config = { url: '', apiKey: '', locale: 'zh' }
  let state = { entries: {}, conflicts: {} }
  /** What the page shows: the last sync, whether one waits for the runs, and whether one is going. */
  let status = { at: null, error: null, summary: '', pending: false, syncing: false }
  let current = null
  const listeners = new Set()
  const emit = () => listeners.forEach(listener => listener())

  async function load() {
    try {
      const raw = JSON.parse(await readFile(configFile, 'utf8'))
      config = { url: String(raw.url ?? '').trim(), apiKey: String(raw.apiKey ?? '').trim(), locale: String(raw.locale ?? 'zh').trim() || 'zh' }
    } catch (cause) {
      if (cause?.code !== 'ENOENT') logger?.warn?.(`dsh-nightshift: ${configFile} 读取失败：${cause?.message ?? cause}`)
    }
    try {
      const raw = JSON.parse(await readFile(stateFile, 'utf8'))
      state = { entries: raw.entries ?? {}, conflicts: raw.conflicts ?? {} }
      status = { ...status, at: raw.at ?? null, error: raw.error ?? null, summary: raw.summary ?? '' }
    } catch (cause) {
      if (cause?.code !== 'ENOENT') logger?.warn?.(`dsh-nightshift: ${stateFile} 读取失败：${cause?.message ?? cause}`)
    }
  }

  const configured = () => Boolean(config.url && config.apiKey)
  const persist = () => writeAtomic(stateFile, `${JSON.stringify({ ...state, at: status.at, error: status.error, summary: status.summary }, null, 2)}\n`)

  /** One full pass. Runs on the knowledge base's queue, so no save lands halfway. */
  async function pass(reason) {
    const wiki = wikiClient(config)
    const remote = new Map((await wiki.list()).filter(page => !WIKI_ONLY.has(page.path)).map(page => [page.path, page]))
    const counts = { pushed: 0, pulled: 0, deleted: 0, conflicts: 0 }
    const failed = []
    await knowledge.sync.exclusive(async () => {
      const local = new Map((await knowledge.sync.readAll()).map(entry => [entry.id, entry]))
      const ids = new Set([...local.keys(), ...remote.keys(), ...Object.keys(state.entries)])
      // Take the wiki's copy here; the bookkeeping holds what was actually written.
      const pull = async (id, page, theirs, note) => {
        const { record } = await knowledge.sync.take(id, page, note)
        state.entries[id] = { local: contentHash(record), remote: contentHash(page), pageId: theirs.id, remoteUpdatedAt: theirs.updatedAt }
        counts.pulled += 1
      }
      const push = async (id, mine, mineHash, theirs) => {
        if (theirs) {
          const updated = await wiki.update(theirs.id, mine)
          state.entries[id] = { local: mineHash, remote: mineHash, pageId: theirs.id, remoteUpdatedAt: updated?.updatedAt ?? theirs.updatedAt }
        } else {
          const created = await wiki.create(mine)
          state.entries[id] = { local: mineHash, remote: mineHash, pageId: created.id, remoteUpdatedAt: created.updatedAt }
        }
        counts.pushed += 1
      }
      for (const id of ids) {
        if (state.conflicts[id]) continue
        try {
          const base = state.entries[id] ?? null
          const mine = local.get(id) ?? null
          const theirs = remote.get(id) ?? null
          const mineHash = mine ? contentHash(mine) : null
          const localChanged = base ? mineHash !== base.local : mine !== null
          let page = null
          let remoteChanged = base ? (theirs?.updatedAt ?? null) !== base.remoteUpdatedAt : theirs !== null
          if (theirs && (remoteChanged || (localChanged && !base))) {
            page = await wiki.page(theirs.id)
            // A save that changed nothing (or our own last push) is not a change.
            if (base && contentHash(page) === base.remote) remoteChanged = false
          }
          if (!localChanged && !remoteChanged) {
            if (base && theirs && base.remoteUpdatedAt !== theirs.updatedAt) state.entries[id] = { ...base, remoteUpdatedAt: theirs.updatedAt }
            continue
          }
          if (localChanged && remoteChanged) {
            if (mine && page && mineHash === contentHash(page)) {
              state.entries[id] = { local: mineHash, remote: mineHash, pageId: theirs.id, remoteUpdatedAt: theirs.updatedAt }
            } else if (!mine && !theirs) {
              delete state.entries[id]
            } else if (mine && !theirs) {
              // Deleted on the wiki, changed here: the change wins and the page comes back.
              await push(id, mine, mineHash, null)
            } else if (!mine) {
              // Deleted here, changed on the wiki: the change wins and the entry comes back.
              await pull(id, page, theirs, `从 wiki 恢复（${page.authorName || '未知'} 在 wiki 上改过）`)
            } else {
              await writeAtomic(conflictFile(id), page.body)
              state.conflicts[id] = { at: new Date().toISOString(), title: page.title, description: page.description, author: page.authorName || '', pageId: theirs.id, remoteUpdatedAt: theirs.updatedAt, remote: contentHash(page) }
              counts.conflicts += 1
            }
            continue
          }
          if (localChanged) {
            if (mine) {
              // Someone may have saved on the wiki since the list was read: leave it to the next sync.
              if (theirs && (await wiki.changedSince(theirs.id, theirs.updatedAt))) continue
              await push(id, mine, mineHash, theirs)
            } else {
              if (theirs) await wiki.remove(theirs.id)
              delete state.entries[id]
              counts.deleted += 1
            }
            continue
          }
          if (theirs) {
            await pull(id, page, theirs, `从 wiki 同步（${page.authorName || '未知'} 在 wiki 上改过）`)
          } else {
            await knowledge.sync.drop(id, '在 wiki 上被删除')
            delete state.entries[id]
            counts.deleted += 1
          }
        } catch (cause) {
          failed.push(`${id}：${cause?.message ?? cause}`)
        }
      }
    })
    const parts = [
      counts.pulled ? `拉取 ${counts.pulled}` : '',
      counts.pushed ? `推送 ${counts.pushed}` : '',
      counts.deleted ? `删除 ${counts.deleted}` : '',
      counts.conflicts ? `新冲突 ${counts.conflicts}` : '',
    ].filter(Boolean)
    if (counts.pulled || counts.deleted) knowledge.sync.changed('sync')
    logger?.info?.(`dsh-nightshift: 知识库同步（${reason}）：${parts.join('、') || '没有变化'}${failed.length ? `；${failed.length} 个失败` : ''}`)
    if (failed.length) throw fail('unavailable', `${failed.length} 个条目没同步成：${failed.join('；')}`)
    return parts.join('、') || '没有变化'
  }

  async function run(reason) {
    status = { ...status, syncing: true, pending: false }
    emit()
    try {
      const summary = await pass(reason)
      status = { ...status, at: Date.now(), error: null, summary }
    } catch (cause) {
      status = { ...status, at: Date.now(), error: String(cause?.message ?? cause) }
      logger?.warn?.(`dsh-nightshift: 知识库同步失败：${status.error}`)
    } finally {
      status = { ...status, syncing: false }
      await persist().catch(cause => logger?.warn?.(`dsh-nightshift: 保存同步状态失败：${cause?.message ?? cause}`))
      emit()
    }
  }

  /**
   * Sync now, or once every run has ended when one is going. Never throws: a
   * failed sync is recorded and shown, and nothing waits on it.
   */
  function request(reason) {
    if (!configured()) return Promise.resolve({ ran: false, why: 'not-configured' })
    if (busy()) {
      if (!status.pending) {
        status = { ...status, pending: true }
        emit()
      }
      return Promise.resolve({ ran: false, why: 'running' })
    }
    if (!current) current = run(reason).finally(() => { current = null })
    return current.then(() => ({ ran: true }))
  }

  /** Called when a run ends: a sync that waited for the runs goes now. */
  function runsEnded() {
    if (status.pending && !busy()) void request('执行结束后补做')
  }

  /** Pick a side of a conflict: the wiki's copy replaces the entry, or the entry goes to the wiki on the next sync. */
  async function resolve(id, side) {
    const conflict = state.conflicts[id]
    if (!conflict) throw fail('invalid-request', `「${id}」没有冲突`)
    if (side === 'wiki') {
      const body = await readFile(conflictFile(id), 'utf8')
      await knowledge.sync.exclusive(async () => {
        const { record } = await knowledge.sync.take(id, { ...conflict, body }, `冲突时选用 wiki 的版本（${conflict.author || '未知'}）`)
        state.entries[id] = { local: contentHash(record), remote: conflict.remote, pageId: conflict.pageId, remoteUpdatedAt: conflict.remoteUpdatedAt }
      })
      knowledge.sync.changed('sync')
    } else if (side === 'local') {
      // The wiki's side counts as known, so the next sync sends the local copy over it.
      state.entries[id] = { local: null, remote: conflict.remote, pageId: conflict.pageId, remoteUpdatedAt: conflict.remoteUpdatedAt }
    } else {
      throw fail('invalid-request', 'side 是 wiki 或 local')
    }
    delete state.conflicts[id]
    await persist()
    emit()
    if (side === 'local') void request('冲突时保留本机的版本')
    return view()
  }

  async function conflictBody(id) {
    if (!state.conflicts[id]) throw fail('invalid-request', `「${id}」没有冲突`)
    return { id, ...state.conflicts[id], body: await readFile(conflictFile(id), 'utf8') }
  }

  /** Change the wiki address and key; the next sync uses them. Switching to another wiki starts the bookkeeping afresh. */
  async function configure(input) {
    const next = {
      url: String(input?.url ?? '').trim().replace(/\/+$/, ''),
      apiKey: input?.apiKey === undefined ? config.apiKey : String(input.apiKey).trim(),
      locale: String(input?.locale ?? config.locale).trim() || 'zh',
    }
    if (next.url && !/^https?:\/\/[^\s/]+/.test(next.url)) throw fail('invalid-request', 'wiki 地址要以 http:// 或 https:// 开头')
    if (next.url && next.apiKey) await wikiClient(next).list()
    if (next.url !== config.url || next.locale !== config.locale) state = { entries: {}, conflicts: {} }
    config = next
    await writeAtomic(configFile, `${JSON.stringify(config, null, 2)}\n`)
    await persist()
    emit()
    void request('修改了 wiki 设置')
    return view()
  }

  function view() {
    return {
      configured: configured(),
      url: config.url,
      locale: config.locale,
      hasKey: Boolean(config.apiKey),
      ...status,
      busy: busy(),
      conflicts: Object.entries(state.conflicts).map(([id, item]) => ({ id, at: item.at, author: item.author })),
      dir: knowledge.dir,
      configFile,
    }
  }

  return {
    load,
    request,
    runsEnded,
    resolve,
    conflictBody,
    configure,
    view,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
