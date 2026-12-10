import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { createTwoFilesPatch } from 'diff'

import { writeAtomic } from './atomic.js'
import { cleanId, contentHash, isShared } from './knowledge-store.js'
import { fail } from './model.js'

/**
 * Lines what the team shares up with a wiki (Wiki.js 2, over its GraphQL API),
 * both ways, at set moments only: on start, when a Session enters nightshift
 * mode, before a run begins, when a run ends, after a Router's change, and on
 * the page's 同步. Never while a run is going anywhere: a request then waits
 * until the runs have ended.
 *
 * What is shared comes in collections, each owning the wiki pages under its
 * paths and turning its items into pages and back: the knowledge base (every
 * page outside the shared job table's folders), and the job table's features,
 * jobs and executions (`ledger-sync.js`). A collection is
 * `{ owns(path), items(), take(id, page, note, expected), drop(id, note, expected),
 * exclusive(fn), changed(), appendOnly }`; `expected` is the hash the local
 * item had in `items()` (null: there was none), and `take` and `drop` may
 * return null when the item moved on since, which leaves it to the next sync;
 * without `expected` the wiki's copy is taken whatever (a conflict resolved).
 * An append-only collection's items are never deleted through the sync, either way.
 *
 * `.sync/state.json` in the knowledge base keeps, per page path, the content
 * hash both sides had at the last sync and the wiki's page id and updatedAt,
 * so each sync knows which side changed: only the local copy → it goes to the
 * wiki; only the wiki's → it comes here; both, differently → a conflict, the
 * wiki's copy kept in `.sync/conflicts/` and the item left alone. Existing
 * conflicts are checked again on every pass and stay in the sync summary. A new
 * wiki save is the manual resolution and comes here. The page may instead hand
 * the conflict to a Router: `readConflict` reads both sides and computes their real
 * line diffs without changing either; `readPage` remains the raw one-sided read,
 * and `syncPage` rechecks the local hash before writing locally and calls
 * Wiki's conflict check immediately before updating. Detected changes abort the
 * write; Wiki.js 2 has no atomic conditional update for the final tiny window. Picking a side remains an explicit
 * fallback. A deletion on one side deletes on the other when the other hasn't
 * changed. The wiki's own home page is not an entry.
 *
 * `knowledge.json` next to the ledger holds `{ url, apiKey, locale }`.
 */

const TIMEOUT_MS = 15_000
const DIFF_TIMEOUT_MS = 2_000
const WIKI_ONLY = new Set(['home'])
const PAGE_FIELDS = ['title', 'description', 'body']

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
    async update(id, entry, checkoutDate = '') {
      // Wiki.js 2's update mutation has no server-side CAS argument. Check at the
      // last possible moment; the remaining simultaneous-write window is its API's.
      if (checkoutDate && await this.changedSince(id, checkoutDate)) {
        throw fail('invalid-state', 'Wiki 在提交前又有新保存：请重新读取 Wiki，再合并')
      }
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

/** The knowledge base as a collection: every page outside the job table's folders. */
function knowledgeCollection(knowledge) {
  return {
    owns: id => !isShared(id),
    items: () => knowledge.sync.readAll(),
    take: async (id, page, note, expected) => {
      const taken = await knowledge.sync.take(id, page, note, expected)
      return taken?.record ?? null
    },
    drop: async (id, note) => { await knowledge.sync.drop(id, note); return true },
    exclusive: operation => knowledge.sync.exclusive(operation),
    changed: () => knowledge.sync.changed('sync'),
    appendOnly: false,
  }
}

export function createKnowledgeSync({ knowledge, collections: shared = [], configFile, busy, logger }) {
  const collections = [knowledgeCollection(knowledge), ...shared]
  const collectionOf = id => collections.find(collection => collection.owns(id))
  const stateFile = path.join(knowledge.dir, '.sync', 'state.json')
  const conflictFile = id => path.join(knowledge.dir, '.sync', 'conflicts', ...id.split('/')) + '.md'
  let config = { url: '', apiKey: '', locale: 'zh' }
  let state = { entries: {}, conflicts: {} }
  /** What the page shows: the last sync, whether one waits for the runs, and whether one is going. */
  let status = { at: null, error: null, summary: '', pending: false, syncing: false }
  let current = null
  let operationQueue = Promise.resolve()
  // Full passes and single-page writes share one queue. In particular, begin's
  // pre-run pass cannot overtake a merge already being written.
  const enqueue = operation => {
    const run = operationQueue.then(operation)
    operationQueue = run.catch(() => undefined)
    return run
  }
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

  /** One full pass, collection by collection; each runs on its own queue (`exclusive`), so no save lands halfway. */
  async function pass(reason) {
    const wiki = wikiClient(config)
    const pages = (await wiki.list()).filter(page => !WIKI_ONLY.has(page.path))
    const counts = { pushed: 0, pulled: 0, deleted: 0, conflicts: 0, resolved: 0 }
    const failed = []
    for (const collection of collections) {
      const pulledBefore = counts.pulled + counts.deleted
      await syncCollection(collection, wiki, new Map(pages.filter(page => collectionOf(page.path) === collection).map(page => [page.path, page])), counts, failed)
      if (counts.pulled + counts.deleted > pulledBefore) collection.changed()
    }
    const parts = [
      counts.pulled ? `拉取 ${counts.pulled}` : '',
      counts.pushed ? `推送 ${counts.pushed}` : '',
      counts.deleted ? `删除 ${counts.deleted}` : '',
      counts.conflicts ? `新冲突 ${counts.conflicts}` : '',
      counts.resolved ? `解决冲突 ${counts.resolved}` : '',
    ].filter(Boolean)
    const unresolved = Object.keys(state.conflicts).length
    if (unresolved) parts.push(`还有 ${unresolved} 个冲突待解决`)
    logger?.info?.(`dsh-nightshift: 同步（${reason}）：${parts.join('、') || '没有变化'}${failed.length ? `；${failed.length} 个失败` : ''}`)
    if (failed.length) throw fail('unavailable', `${failed.length} 页没同步成：${failed.join('；')}`)
    return parts.join('、') || '没有变化'
  }

  /** One collection's items against its pages (`remote`, by path). */
  async function syncCollection(collection, wiki, remote, counts, failed) {
    await collection.exclusive(async () => {
      const local = new Map((await collection.items()).map(entry => [entry.id, entry]))
      const ids = new Set([...local.keys(), ...remote.keys(), ...Object.keys(state.entries).filter(id => collectionOf(id) === collection)])
      // Take the wiki's copy here; the bookkeeping holds what was actually written.
      const pull = async (id, page, theirs, note, expected) => {
        const record = await collection.take(id, page, note, expected)
        if (!record) return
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
        try {
          const base = state.entries[id] ?? null
          const mine = local.get(id) ?? null
          const theirs = remote.get(id) ?? null
          const mineHash = mine ? contentHash(mine) : null
          const conflict = state.conflicts[id]
          if (conflict) {
            // A new save on the wiki is the manual resolution: take that whole page.
            // Until then the conflict stays visible; it is never a silent no-op.
            if (!theirs || theirs.updatedAt === conflict.remoteUpdatedAt) continue
            const latest = await wiki.page(theirs.id)
            const before = counts.pulled
            await pull(id, latest, theirs, `在 Wiki 中解决了冲突（${latest.authorName || '未知'}）`, mineHash)
            if (counts.pulled === before) continue
            delete state.conflicts[id]
            counts.resolved += 1
            continue
          }
          // An append-only item gone here was let go locally (kept out of the newest), and one gone from the wiki was tidied there: neither is a deletion.
          if (collection.appendOnly && base && (!mine || !theirs)) continue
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
              await pull(id, page, theirs, `从 wiki 恢复（${page.authorName || '未知'} 在 wiki 上改过）`, null)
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
            await pull(id, page, theirs, `从 wiki 同步（${page.authorName || '未知'} 在 wiki 上改过）`, mineHash)
          } else if (await collection.drop(id, '在 wiki 上被删除', mineHash)) {
            delete state.entries[id]
            counts.deleted += 1
          }
        } catch (cause) {
          failed.push(`${id}：${cause?.message ?? cause}`)
        }
      }
    })
  }

  async function run(reason) {
    status = { ...status, syncing: true, pending: false }
    emit()
    try {
      const summary = await pass(reason)
      status = { ...status, at: Date.now(), error: null, summary }
    } catch (cause) {
      status = { ...status, at: Date.now(), error: String(cause?.message ?? cause) }
      logger?.warn?.(`dsh-nightshift: 和 wiki 同步失败：${status.error}`)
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
    if (!current) {
      const operation = enqueue(async () => {
        if (busy()) {
          status = { ...status, pending: true }
          emit()
          return { ran: false, why: 'running' }
        }
        await run(reason)
        return { ran: true }
      })
      const tracked = operation.finally(() => { if (current === tracked) current = null })
      current = tracked
    }
    return current
  }

  /** Called when a run ends: a sync that waited for the runs goes now. */
  function runsEnded() {
    if (status.pending && !busy()) void request('执行结束后补做')
  }

  const pageView = (id, page) => page ? {
    path: id,
    title: String(page.title ?? ''),
    description: String(page.description ?? ''),
    body: String(page.body ?? ''),
    contentHash: contentHash(page),
    updatedAt: String(page.updatedAt ?? ''),
    ...(typeof page.id === 'number' ? { pageId: page.id } : {}),
    ...(page.authorName ? { author: page.authorName } : {}),
  } : null

  async function localPage(collection, id) {
    return (await collection.items()).find(item => item.id === id) ?? null
  }

  /** A real in-process line diff; no temporary files or host diff executable. */
  function fieldDiff(field, mine, theirs) {
    const before = String(mine?.[field] ?? '')
    const after = String(theirs?.[field] ?? '')
    if (before === after) return { changed: false, coarse: false, patch: '' }
    const patch = createTwoFilesPatch(`local/${field}`, `wiki/${field}`, before, after, '', '', { context: 3, timeout: DIFF_TIMEOUT_MS })
    if (patch !== undefined) return { changed: true, coarse: false, patch }
    // A pathological comparison must still show every difference rather than
    // silently returning no patch. The full texts accompany these coarse hunks.
    const terminated = text => text === '' || text.endsWith('\n') ? text : `${text}\n`
    const lines = text => {
      const value = terminated(text).replace(/\r\n/g, '\n')
      return value === '' ? [] : value.slice(0, -1).split('\n')
    }
    const oldLines = lines(before)
    const newLines = lines(after)
    const oldStart = oldLines.length > 0 ? 1 : 0
    const newStart = newLines.length > 0 ? 1 : 0
    return {
      changed: true,
      coarse: true,
      patch: [
        `--- local/${field}`,
        `+++ wiki/${field}`,
        `@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`,
        ...oldLines.map(line => `-${line}`),
        ...newLines.map(line => `+${line}`),
      ].join('\n') + '\n',
    }
  }

  function comparePages(mine, theirs) {
    return {
      direction: 'local → Wiki：- 是本机内容，+ 是 Wiki 内容',
      fields: Object.fromEntries(PAGE_FIELDS.map(field => [field, fieldDiff(field, mine, theirs)])),
    }
  }

  async function remotePage(wiki, id) {
    const listed = (await wiki.list()).find(page => page.path === id)
    return listed ? await wiki.page(listed.id) : null
  }

  /** Read either side's raw shared page without changing the other side. */
  async function readPage(value, source) {
    const id = cleanId(value)
    if (WIKI_ONLY.has(id)) throw fail('invalid-request', `wiki 的 ${id} 页面不参与夜班同步`)
    const collection = collectionOf(id)
    if (!collection) throw fail('unknown-entry', `没有负责「${id}」的同步集合`)
    if (source === 'local') return pageView(id, await collection.exclusive(() => localPage(collection, id)))
    if (source !== 'wiki') throw fail('invalid-request', 'source 是 local 或 wiki')
    if (!configured()) throw fail('invalid-state', '还没有连接 wiki')
    return pageView(id, await remotePage(wikiClient(config), id))
  }

  /** Read both sides of one live conflict and compare them in one tool call. */
  async function readConflict(value) {
    const id = cleanId(value)
    const conflict = state.conflicts[id]
    if (!conflict) throw fail('invalid-request', `「${id}」没有冲突`)
    const mine = await readPage(id, 'local')
    const theirs = await readPage(id, 'wiki')
    if (state.conflicts[id] !== conflict) throw fail('invalid-state', `「${id}」的冲突在读取期间已被解决，请停止提交并查看当前状态`)
    return { path: id, local: mine, wiki: theirs, comparison: comparePages(mine, theirs) }
  }

  /**
   * Put one final page on both sides, guarded by the versions the caller read.
   * This is a general single-page operation; a conflict is just one use of it.
   */
  async function syncPageNow(input) {
    const id = cleanId(input?.path)
    if (WIKI_ONLY.has(id)) throw fail('invalid-request', `wiki 的 ${id} 页面不参与夜班同步`)
    const collection = collectionOf(id)
    if (!collection) throw fail('unknown-entry', `没有负责「${id}」的同步集合`)
    if (!configured()) throw fail('invalid-state', '还没有连接 wiki')
    if (busy()) throw fail('invalid-state', '有执行在进行，结束后再同步')
    const expectedLocal = String(input?.expected_local_hash ?? '').trim()
    const expectedWiki = String(input?.expected_wiki_updated_at ?? '').trim()
    const reread = source => state.conflicts[id]
      ? '请用 nightshift_conflict_read 重新读取双方及 diff，再合并'
      : `请用 nightshift_page_read source=${source} 重新读取，再合并`
    const note = String(input?.note ?? '').trim()
    if (!note) throw fail('invalid-request', 'note 必填：写明这次同步了什么、为什么')
    if (typeof input?.body !== 'string') throw fail('invalid-request', 'body 必须是完整的页面 Markdown')
    const wiki = wikiClient(config)
    status = { ...status, syncing: true }
    emit()
    try {
      // Never hold a local collection's write lock over a wiki request. The
      // final take() rechecks the expected local hash under a fresh lock.
      const mine = await collection.exclusive(() => localPage(collection, id))
      const mineHash = mine ? contentHash(mine) : ''
      if (mineHash !== expectedLocal) {
        throw fail('invalid-state', `本机的「${id}」在读取后又变了：${reread('local')}`)
      }
      const theirs = await remotePage(wiki, id)
      const wikiVersion = String(theirs?.updatedAt ?? '')
      if (wikiVersion !== expectedWiki) {
        throw fail('invalid-state', `Wiki 上的「${id}」在读取后又变了：${reread('wiki')}`)
      }
      if (theirs && await wiki.changedSince(theirs.id, expectedWiki)) {
        throw fail('invalid-state', `Wiki 上的「${id}」在提交前又变了：${reread('wiki')}`)
      }
      if (busy()) throw fail('invalid-state', '执行已经开始，这次单页同步没有写入；结束后再处理')
      const record = await collection.exclusive(() => collection.take(id, { title: input.title, description: input.description, body: input.body }, note, mine ? mineHash : null))
      if (!record) throw fail('invalid-state', `本机的「${id}」在写入时变了：请重新读取后再合并`)
      collection.changed()
      let written
      try {
        written = theirs
          ? await wiki.update(theirs.id, record, expectedWiki)
          : await wiki.create(record)
      } catch (cause) {
        throw fail('unavailable', `合并结果已写入本机，但推送 Wiki 失败：${cause?.message ?? cause}。${state.conflicts[id] ? '冲突仍保留；' : ''}重新读取两边后再同步`)
      }
      state.entries[id] = {
        local: contentHash(record),
        remote: contentHash(record),
        pageId: theirs?.id ?? written.id,
        remoteUpdatedAt: written?.updatedAt ?? theirs?.updatedAt ?? '',
      }
      delete state.conflicts[id]
      const unresolved = Object.keys(state.conflicts).length
      status = { ...status, at: Date.now(), error: null, summary: `单页同步 ${id}${unresolved ? `；还有 ${unresolved} 个冲突待解决` : ''}` }
      await persist()
      emit()
      return { page: pageView(id, record), remainingConflicts: unresolved }
    } catch (cause) {
      status = { ...status, at: Date.now(), error: String(cause?.message ?? cause) }
      await persist().catch(persistError => logger?.warn?.(`dsh-nightshift: 保存同步状态失败：${persistError?.message ?? persistError}`))
      emit()
      throw cause
    } finally {
      status = { ...status, syncing: false }
      emit()
    }
  }

  function syncPage(input) {
    return enqueue(() => syncPageNow(input))
  }

  /** Pick a side of a conflict: the wiki's copy replaces the entry, or the entry goes to the wiki on the next sync. */
  async function resolveNow(id, side) {
    if (busy()) throw fail('invalid-state', '有执行在进行，结束后再解决冲突')
    const conflict = state.conflicts[id]
    if (!conflict) throw fail('invalid-request', `「${id}」没有冲突`)
    if (side === 'wiki') {
      const body = await readFile(conflictFile(id), 'utf8')
      const collection = collectionOf(id)
      await collection.exclusive(async () => {
        const record = await collection.take(id, { ...conflict, body }, `冲突时选用 wiki 的版本（${conflict.author || '未知'}）`)
        state.entries[id] = { local: contentHash(record), remote: conflict.remote, pageId: conflict.pageId, remoteUpdatedAt: conflict.remoteUpdatedAt }
      })
      collection.changed()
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

  function resolve(id, side) {
    return enqueue(() => resolveNow(id, side))
  }

  async function conflictBody(id) {
    if (!state.conflicts[id]) throw fail('invalid-request', `「${id}」没有冲突`)
    return {
      id,
      ...state.conflicts[id],
      local: await readPage(id, 'local'),
      body: await readFile(conflictFile(id), 'utf8'),
    }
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
      conflicts: Object.entries(state.conflicts).map(([id, item]) => ({ id, at: item.at, author: item.author, title: item.title })),
      dir: knowledge.dir,
      configFile,
    }
  }

  return {
    load,
    request,
    runsEnded,
    readPage,
    readConflict,
    syncPage,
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
