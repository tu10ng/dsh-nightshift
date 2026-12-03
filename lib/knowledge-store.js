import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { writeAtomic } from './atomic.js'
import { fail } from './model.js'

/**
 * The knowledge base: a local directory of plain Markdown files, one entry per
 * file, `<dir>/<id>.md` where the id is a path such as 「订单服务压测」 or
 * 「常驻/共享机器规矩」. It belongs to no wiki: Routers and Workers only read
 * and write here, online or not, and `knowledge-sync.js` lines it up with a shared
 * wiki at set moments. A file may be edited by hand; a small front matter
 * holds the title, the description, when it last changed and the latest
 * change notes (JSON values), and the body is the entry itself.
 *
 * Entries under 常驻/ hold standing rules: their whole bodies go into every
 * Router's and Worker's context, the way CLAUDE.md does, and together stay
 * under MAX_PINNED characters. The rest are listed by title and description
 * and read when needed. The context provider is synchronous, so `memory()`
 * serves a cache refreshed at load, after each change and on every full list.
 *
 * A change first copies the version it replaces to `.history/<id>/<at>.md`, so
 * a listed version can be read back; deleting keeps the last one there too.
 * Folders starting with a dot (`.history`, `.sync`) are never entries.
 */

export const PINNED_DIR = '常驻'
export const MAX_PINNED = 8_000
const MAX_ENTRIES = 500
const MAX_BODY = 100_000
const MAX_CHANGES = 20
const RESERVED = new Set(['con', 'prn', 'aux', 'nul', ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap(n => [`com${n}`, `lpt${n}`])])
const BAD_SEGMENT = /[\\:*?"<>|\u0000-\u001f]/

/** An entry id: 1–4 path segments joined by `/`, each usable as a file name on every OS. */
export function cleanId(value) {
  const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/\.md$/i, '').replace(/^\/+|\/+$/g, '')
  const segments = raw.split('/').map(segment => segment.trim())
  const bad = !raw || segments.length > 4 || segments.some(segment => !segment || segment.length > 100 || segment.startsWith('.') || segment.endsWith('.') || BAD_SEGMENT.test(segment) || RESERVED.has(segment.toLowerCase()))
  if (bad) throw fail('invalid-request', `条目「${value ?? ''}」不合法：写成「名称」或「目录/名称」，如「订单服务压测」「常驻/共享机器规矩」，不能含 \\ : * ? " < > |`)
  return segments.join('/')
}

export const isPinned = id => id.startsWith(`${PINNED_DIR}/`)

function cleanTitle(value) {
  const title = String(value ?? '').trim()
  if (!title || title.length > 200 || /[\u0000-\u001f]/.test(title)) throw fail('invalid-request', 'title 必须是 1–200 字的单行文本')
  return title
}

function cleanBody(value) {
  const body = String(value ?? '').replace(/\r\n/g, '\n')
  if (!body.trim() || body.length > MAX_BODY) throw fail('invalid-request', `正文必须是 1–${MAX_BODY} 字`)
  return body
}

function cleanNote(value) {
  const note = String(value ?? '').trim()
  if (!note || note.length > 1_000) throw fail('invalid-request', 'note 必须是 1–1000 字，写明这次改了什么、依据是什么')
  return note
}

const cleanDescription = value => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 1_000)

function parseChanges(value) {
  return Array.isArray(value)
    ? value.filter(item => item && typeof item.note === 'string').map(item => ({ at: String(item.at ?? ''), note: item.note }))
    : []
}

function parse(id, raw) {
  const source = (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(source)
  const meta = {}
  if (match) {
    for (const line of match[1].split('\n')) {
      const at = line.indexOf(':')
      if (at <= 0) continue
      const value = line.slice(at + 1).trim()
      try {
        meta[line.slice(0, at).trim()] = value.startsWith('"') || value.startsWith('[') ? JSON.parse(value) : value
      } catch {
        meta[line.slice(0, at).trim()] = value
      }
    }
  }
  return {
    id,
    title: String(meta.title || meta.name || id.split('/').at(-1)),
    description: String(meta.description || ''),
    pinned: isPinned(id),
    updatedAt: String(meta.updatedAt || ''),
    changes: parseChanges(meta.changes),
    body: match ? source.slice(match[0].length) : source,
  }
}

function serialize(record) {
  const body = record.body.endsWith('\n') ? record.body : `${record.body}\n`
  return [
    '---',
    `title: ${JSON.stringify(record.title)}`,
    `description: ${JSON.stringify(record.description)}`,
    `updatedAt: ${JSON.stringify(record.updatedAt)}`,
    `changes: ${JSON.stringify(record.changes)}`,
    '---',
    body,
  ].join('\n')
}

/** What two copies of an entry are compared by: its title, description and body. */
export function contentHash({ title, description, body }) {
  return createHash('sha256').update(`${title}\n${description}\n${String(body).replace(/\r\n/g, '\n').trimEnd()}\n`).digest('hex')
}

const summaryOf = ({ body, changes, ...rest }) => rest

export function createKnowledgeStore({ dir, logger }) {
  const root = path.resolve(dir)
  let queue = Promise.resolve()
  /** What `memory()` serves: pinned entries whole, the rest as a catalog. */
  let cache = { pinned: [], catalog: [] }
  /** Old template ids → entry ids, for plans saved before the knowledge base. */
  let legacy = {}
  const listeners = new Set()
  const serial = operation => {
    const run = queue.then(operation)
    queue = run.catch(() => undefined)
    return run
  }
  const fileOf = id => path.join(root, ...id.split('/')) + '.md'
  const historyDir = id => path.join(root, '.history', ...id.split('/'))
  const versionFile = (id, at) => path.join(historyDir(id), `${String(at).replace(/[^0-9A-Za-z]/g, '') || 'unknown'}.md`)

  async function ids() {
    let entries
    try {
      entries = await readdir(root, { recursive: true, withFileTypes: true })
    } catch (cause) {
      if (cause?.code === 'ENOENT') return []
      throw cause
    }
    const found = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
      const relative = path.relative(root, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join('/')
      if (relative.split('/').some(segment => segment.startsWith('.'))) continue
      try {
        found.push(cleanId(relative))
      } catch {
        logger?.warn?.(`dsh-nightshift: 知识库文件 ${relative} 的名称不合法，已跳过`)
      }
    }
    return found
  }

  /** The current version, or with `version` (an `updatedAt` from the change log) a kept earlier one. */
  async function read(value, { version } = {}) {
    let id = cleanId(value)
    if (legacy[id]) id = legacy[id]
    let current
    try {
      current = parse(id, await readFile(fileOf(id), 'utf8'))
    } catch (cause) {
      if (cause?.code !== 'ENOENT') throw cause
      // A deleted entry can still be read at a kept version.
      if (!version) throw fail('unknown-entry', `知识库里没有「${id}」`)
    }
    if (current && (!version || version === current.updatedAt)) return current
    try {
      return parse(id, await readFile(versionFile(id, version), 'utf8'))
    } catch (cause) {
      if (cause?.code === 'ENOENT') throw fail('unknown-entry', `「${id}」没有保留 ${version} 的版本`)
      throw cause
    }
  }

  /** Keep the version a change is about to replace; only the newest MAX_CHANGES stay. */
  async function keep(record) {
    const folder = historyDir(record.id)
    await mkdir(folder, { recursive: true })
    await writeFile(versionFile(record.id, record.updatedAt || new Date().toISOString()), serialize(record), 'utf8')
    const kept = (await readdir(folder)).filter(name => name.endsWith('.md')).sort()
    await Promise.all(kept.slice(0, Math.max(0, kept.length - MAX_CHANGES)).map(name => rm(path.join(folder, name), { force: true })))
  }

  async function write(record) {
    const file = fileOf(record.id)
    await writeAtomic(file, serialize(record), path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`))
    return summaryOf(record)
  }

  async function readAll() {
    const records = []
    for (const id of await ids()) {
      try {
        records.push(await read(id))
      } catch (cause) {
        logger?.warn?.(`dsh-nightshift: 知识库条目 ${id} 读取失败，已跳过：${cause?.message ?? cause}`)
      }
    }
    return records
  }

  function remember(records) {
    const sorted = [...records].sort((a, b) => a.id.localeCompare(b.id))
    cache = {
      pinned: sorted.filter(record => record.pinned).map(({ id, title, body }) => ({ id, title, body })),
      catalog: sorted.filter(record => !record.pinned).map(({ id, title, description }) => ({ id, title, description })),
    }
  }

  async function refresh() {
    remember(await readAll())
  }

  function changed(reason) {
    refresh()
      .catch(cause => logger?.warn?.(`dsh-nightshift: 刷新知识库失败：${cause?.message ?? cause}`))
      .finally(() => {
        for (const listener of [...listeners]) {
          try {
            listener(reason)
          } catch (cause) {
            logger?.warn?.(`dsh-nightshift: 知识库监听器失败：${cause?.message ?? cause}`)
          }
        }
      })
  }

  /** Pinned first, then newest first; `query` matches the id, title, description or body. */
  async function list({ query = '' } = {}) {
    const records = await readAll()
    remember(records)
    const needle = String(query).trim().toLowerCase()
    return records
      .filter(record => !needle || [record.id, record.title, record.description, record.body].some(value => value.toLowerCase().includes(needle)))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt))
      .map(summaryOf)
  }

  /** Pinned bodies together must fit; `next` replaces the entry with its id. */
  async function checkPinned(next) {
    if (!next.pinned) return
    const others = (await readAll()).filter(record => record.pinned && record.id !== next.id)
    const total = others.reduce((sum, record) => sum + record.body.length, 0) + next.body.length
    if (total > MAX_PINNED) {
      throw fail('invalid-request', `常驻条目合计不能超过 ${MAX_PINNED} 字（这次保存后是 ${total} 字）。先精简，或者把只和某类工作有关的内容移到常驻/以外的条目`)
    }
  }

  /**
   * `entry` updates an existing entry with the fields given; otherwise `path`
   * creates one (with `title` and `body`). Every save records its `note`.
   */
  function save(input) {
    return serial(async () => {
      const now = new Date().toISOString()
      const change = { at: now, note: cleanNote(input?.note) }
      if (!input?.entry) {
        const id = cleanId(input?.path)
        const existing = await ids()
        if (existing.length >= MAX_ENTRIES) throw fail('invalid-state', `知识库已有 ${MAX_ENTRIES} 个条目，请更新已有条目`)
        if (existing.includes(id)) throw fail('invalid-state', `「${id}」已存在；要改它就用 entry 更新`)
        const created = {
          id,
          title: cleanTitle(input.title ?? id.split('/').at(-1)),
          description: cleanDescription(input.description),
          pinned: isPinned(id),
          updatedAt: now,
          changes: [change],
          body: cleanBody(input.body),
        }
        await checkPinned(created)
        const saved = await write(created)
        changed('save')
        return saved
      }
      const current = await read(input.entry)
      if (input.title === undefined && input.description === undefined && input.body === undefined) {
        throw fail('invalid-request', '更新条目至少需要 title、description 或 body 之一')
      }
      const next = {
        ...current,
        title: input.title === undefined ? current.title : cleanTitle(input.title),
        description: input.description === undefined ? current.description : cleanDescription(input.description),
        body: input.body === undefined ? current.body : cleanBody(input.body),
        updatedAt: now,
        changes: [...current.changes, change].slice(-MAX_CHANGES),
      }
      await checkPinned(next)
      await keep(current)
      const saved = await write(next)
      changed('save')
      return saved
    })
  }

  /** Move the entry's last version into its kept versions and drop it from the list. */
  function remove(value, note) {
    return serial(async () => {
      const current = await read(value)
      const reason = cleanNote(note)
      const at = new Date().toISOString()
      await keep(current)
      // The deletion itself is the newest kept entry, so the log says why it went.
      await keep({ ...current, updatedAt: at, changes: [...current.changes, { at, note: `删除：${reason}` }].slice(-MAX_CHANGES) })
      await rm(fileOf(current.id), { force: true })
      changed('remove')
      return { ...summaryOf(current), deletedAt: at }
    })
  }

  /**
   * For the sync, which runs on the same queue as saves: every entry whole,
   * and writes that take the wiki's copy (kept versions and a change note
   * like any other change) or drop an entry the wiki deleted.
   */
  const sync = {
    exclusive: operation => serial(operation),
    readAll,
    async take(id, { title, description, body }, note) {
      let current = null
      try {
        current = await read(id)
      } catch (cause) {
        if (cause?.code !== 'unknown-entry') throw cause
      }
      const at = new Date().toISOString()
      if (current) await keep(current)
      const record = {
        id,
        title: String(title || id.split('/').at(-1)).trim().slice(0, 200),
        description: cleanDescription(description),
        pinned: isPinned(id),
        updatedAt: at,
        changes: [...(current?.changes ?? []), { at, note }].slice(-MAX_CHANGES),
        body: String(body ?? '').replace(/\r\n/g, '\n'),
      }
      return write(record).then(saved => ({ saved, record }))
    },
    async drop(id, note) {
      const current = await read(id)
      const at = new Date().toISOString()
      await keep(current)
      await keep({ ...current, updatedAt: at, changes: [...current.changes, { at, note }].slice(-MAX_CHANGES) })
      await rm(fileOf(id), { force: true })
    },
    changed,
  }

  /**
   * The first time, the templates of earlier versions move in: pinned ones
   * under 常驻/, each named by its title. The old directory is left as it was.
   */
  async function migrate(templatesDir) {
    const mapFile = path.join(root, '.sync', 'legacy.json')
    try {
      legacy = JSON.parse(await readFile(mapFile, 'utf8'))
      return 0
    } catch (cause) {
      if (cause?.code !== 'ENOENT') logger?.warn?.(`dsh-nightshift: 读取 ${mapFile} 失败：${cause?.message ?? cause}`)
    }
    let names
    try {
      names = (await readdir(templatesDir)).filter(name => name.endsWith('.md'))
    } catch (cause) {
      if (cause?.code === 'ENOENT') names = []
      else throw cause
    }
    const taken = new Set(await ids())
    const map = {}
    for (const name of names) {
      const oldId = name.slice(0, -3)
      const raw = await readFile(path.join(templatesDir, name), 'utf8')
      const old = parse(oldId, raw)
      const pinned = /^pinned:\s*true\s*$/m.test(raw.split(/\n---/)[0] ?? '')
      const base = old.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/^\.+|\.+$/g, '').trim().slice(0, 100) || oldId
      let id = cleanId(pinned ? `${PINNED_DIR}/${base}` : base)
      if (taken.has(id)) id = cleanId(pinned ? `${PINNED_DIR}/${base}-${oldId}` : `${base}-${oldId}`)
      taken.add(id)
      const at = new Date().toISOString()
      await write({ ...old, id, pinned: isPinned(id), updatedAt: old.updatedAt || at, changes: [...old.changes, { at, note: `从模板 ${oldId} 迁入知识库` }].slice(-MAX_CHANGES) })
      map[oldId] = id
    }
    await writeAtomic(mapFile, `${JSON.stringify(map, null, 2)}\n`)
    legacy = map
    if (names.length) logger?.info?.(`dsh-nightshift: 已把 ${names.length} 个模板迁入知识库 ${root}`)
    return names.length
  }

  return {
    dir: root,
    list,
    read,
    save,
    remove,
    refresh,
    migrate,
    memory: () => cache,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    sync,
  }
}
