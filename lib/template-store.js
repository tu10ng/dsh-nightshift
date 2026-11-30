import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { fail } from './model.js'

/**
 * The Router's own Markdown prompt templates, one file per template:
 * `<dir>/<id>.md` with a small JSON-valued front matter (name, description,
 * createdAt, updatedAt, and `changes`: the latest change notes, newest last).
 * An update first copies the version it replaces to
 * `<dir>/.history/<id>/<updatedAt>.md`, so any listed version can be read back. The id is the file name and never changes; the name
 * is a free display label. Bodies are plain prompts: nothing parses, merges or
 * executes them.
 *
 * A `pinned` template (常驻) holds standing rules: its whole body goes into
 * every Router's and Worker's context, the way CLAUDE.md does, so it survives
 * compaction. Their bodies together stay under MAX_PINNED characters. The
 * context provider is synchronous, so `memory()` serves a cache refreshed at
 * load, after each save, and whenever the full list is read.
 *
 * The id is given at creation (or made from the name) and never changes after.
 * Deleting moves the last version into `.history/<id>/` with a `deleted` note,
 * so it can be read back, and restored by creating it again under the same id.
 */

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
const RESERVED = new Set(['con', 'prn', 'aux', 'nul', ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap(n => [`com${n}`, `lpt${n}`])])
const MAX_TEMPLATES = 200
const MAX_BODY = 100_000
const MAX_CHANGES = 20
export const MAX_PINNED = 8_000

function cleanId(value) {
  const id = String(value ?? '').trim()
  if (!ID_PATTERN.test(id) || RESERVED.has(id)) throw fail('invalid-request', `模板 id「${id}」不合法`)
  return id
}

function cleanName(value) {
  const name = String(value ?? '').trim()
  if (!name || name.length > 200 || /[\u0000-\u001f]/.test(name)) throw fail('invalid-request', '模板 name 必须是 1–200 字的单行文本')
  return name
}

function cleanBody(value) {
  const body = String(value ?? '').replace(/\r\n/g, '\n')
  if (!body.trim() || body.length > MAX_BODY) throw fail('invalid-request', `模板正文必须是 1–${MAX_BODY} 字`)
  return body
}

function cleanNote(value) {
  const note = String(value ?? '').trim()
  if (!note || note.length > 1_000) throw fail('invalid-request', 'note 必须是 1–1000 字，写明这次改了什么、依据是什么')
  return note
}

function parseChanges(value) {
  return Array.isArray(value)
    ? value.filter(item => item && typeof item.note === 'string').map(item => ({ at: String(item.at ?? ''), note: item.note }))
    : []
}

function parse(id, raw) {
  const source = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source)
  const meta = {}
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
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
    name: String(meta.name || id),
    description: String(meta.description || ''),
    createdAt: String(meta.createdAt || ''),
    updatedAt: String(meta.updatedAt || ''),
    pinned: meta.pinned === true || meta.pinned === 'true',
    changes: parseChanges(meta.changes),
    body: match ? source.slice(match[0].length) : source,
  }
}

function serialize(record) {
  const body = record.body.endsWith('\n') ? record.body : `${record.body}\n`
  return [
    '---',
    `name: ${JSON.stringify(record.name)}`,
    `description: ${JSON.stringify(record.description)}`,
    `createdAt: ${JSON.stringify(record.createdAt)}`,
    `updatedAt: ${JSON.stringify(record.updatedAt)}`,
    ...(record.pinned ? ['pinned: true'] : []),
    `changes: ${JSON.stringify(record.changes)}`,
    '---',
    body,
  ].join('\n')
}

const summaryOf = ({ body, changes, ...rest }) => rest

export function createTemplateStore({ dir, logger }) {
  const root = path.resolve(dir)
  let queue = Promise.resolve()
  /** What `memory()` serves: pinned templates whole, the rest as a catalog. */
  let cache = { pinned: [], catalog: [] }
  const serial = operation => {
    const run = queue.then(operation)
    queue = run.catch(() => undefined)
    return run
  }

  async function ids() {
    try {
      const entries = await readdir(root, { withFileTypes: true })
      return entries
        .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
        .map(entry => entry.name.slice(0, -3))
        .filter(id => ID_PATTERN.test(id) && !RESERVED.has(id))
    } catch (cause) {
      if (cause?.code === 'ENOENT') return []
      throw cause
    }
  }

  const historyDir = id => path.join(root, '.history', id)
  const versionFile = (id, at) => path.join(historyDir(id), `${String(at).replace(/[^0-9A-Za-z]/g, '') || 'unknown'}.md`)

  /** The current version, or with `version` (an `updatedAt` from the change log) a kept earlier one. */
  async function read(id, { version } = {}) {
    const value = cleanId(id)
    let current
    try {
      current = parse(value, await readFile(path.join(root, `${value}.md`), 'utf8'))
    } catch (cause) {
      if (cause?.code !== 'ENOENT') throw cause
      // A deleted template can still be read at a kept version.
      if (!version) throw fail('unknown-template', `没有模板 ${value}`)
    }
    if (current && (!version || version === current.updatedAt)) return current
    try {
      return parse(value, await readFile(versionFile(value, version), 'utf8'))
    } catch (cause) {
      if (cause?.code === 'ENOENT') throw fail('unknown-template', `模板 ${value} 没有保留 ${version} 的版本`)
      throw cause
    }
  }

  /** Keep the version an update is about to replace; only the newest MAX_CHANGES stay. */
  async function keep(record) {
    const dir = historyDir(record.id)
    await mkdir(dir, { recursive: true })
    await writeFile(versionFile(record.id, record.updatedAt), serialize(record), 'utf8')
    const kept = (await readdir(dir)).filter(name => name.endsWith('.md')).sort()
    await Promise.all(kept.slice(0, Math.max(0, kept.length - MAX_CHANGES)).map(name => rm(path.join(dir, name), { force: true })))
  }

  async function write(record) {
    await mkdir(root, { recursive: true })
    const file = path.join(root, `${record.id}.md`)
    const tmp = path.join(root, `.${record.id}.${randomUUID()}.tmp`)
    try {
      await writeFile(tmp, serialize(record), 'utf8')
      await rename(tmp, file)
    } catch (cause) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw cause
    }
    return summaryOf(record)
  }

  async function readAll() {
    const records = []
    for (const id of await ids()) {
      try {
        records.push(await read(id))
      } catch (cause) {
        logger?.warn?.(`dsh-nightshift: 模板 ${id} 读取失败，已跳过：${cause?.message ?? cause}`)
      }
    }
    return records
  }

  function remember(records) {
    const sorted = [...records].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    cache = {
      pinned: sorted.filter(record => record.pinned).map(({ id, name, body }) => ({ id, name, body })),
      catalog: sorted.filter(record => !record.pinned).map(({ id, name, description }) => ({ id, name, description })),
    }
  }

  /** Re-read every template into the `memory()` cache. */
  async function refresh() {
    remember(await readAll())
  }

  /** Newest first, pinned ones first; `query` matches name, description or body. */
  async function list({ query = '' } = {}) {
    const records = await readAll()
    remember(records)
    const needle = String(query).trim().toLowerCase()
    return records
      .filter(record => !needle || [record.name, record.description, record.body].some(value => value.toLowerCase().includes(needle)))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt))
      .map(summaryOf)
  }

  /**
   * Create when `templateId` is omitted; otherwise update the given fields.
   * Every save records its `note` in the template's change log.
   */
  function save(input) {
    return serial(async () => {
      const saved = await saveOne(input)
      await refresh().catch(cause => logger?.warn?.(`dsh-nightshift: 刷新常驻模板失败：${cause?.message ?? cause}`))
      return saved
    })
  }

  /** Pinned bodies together must fit; `next` replaces the template with its id. */
  async function checkPinned(next) {
    if (!next.pinned) return
    const others = (await readAll()).filter(record => record.pinned && record.id !== next.id)
    const total = others.reduce((sum, record) => sum + record.body.length, 0) + next.body.length
    if (total > MAX_PINNED) {
      throw fail('invalid-request', `常驻模板合计不能超过 ${MAX_PINNED} 字（这次保存后是 ${total} 字）。先精简，或者把只和某类工作有关的内容改成按需模板`)
    }
  }

  async function saveOne(input) {
    {
      const now = new Date().toISOString()
      const change = { at: now, note: cleanNote(input?.note) }
      if (!input?.templateId) {
        const existing = await ids()
        if (existing.length >= MAX_TEMPLATES) throw fail('invalid-state', `模板已达上限 ${MAX_TEMPLATES} 份，请更新已有模板`)
        const slug = cleanName(input?.name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
        let id = `${slug || 'template'}-${randomBytes(4).toString('hex')}`
        if (input.id !== undefined && input.id !== null && input.id !== '') {
          id = cleanId(input.id)
          if (existing.includes(id)) throw fail('invalid-state', `模板 id「${id}」已存在；要改它就传 templateId 更新`)
        }
        const created = {
          id,
          name: cleanName(input.name),
          description: String(input.description ?? '').trim().slice(0, 1_000),
          createdAt: now,
          updatedAt: now,
          pinned: input.pinned === true,
          changes: [change],
          body: cleanBody(input.body),
        }
        await checkPinned(created)
        return write(created)
      }
      const current = await read(input.templateId)
      if (input.name === undefined && input.description === undefined && input.body === undefined && typeof input.pinned !== 'boolean') {
        throw fail('invalid-request', '更新模板至少需要 name、description、body 或 pinned 之一')
      }
      const next = {
        ...current,
        name: input.name === undefined ? current.name : cleanName(input.name),
        description: input.description === undefined ? current.description : String(input.description).trim().slice(0, 1_000),
        body: input.body === undefined ? current.body : cleanBody(input.body),
        pinned: typeof input.pinned === 'boolean' ? input.pinned : current.pinned,
        updatedAt: now,
        changes: [...current.changes, change].slice(-MAX_CHANGES),
      }
      await checkPinned(next)
      await keep(current)
      return write(next)
    }
  }

  /** Move the template's last version into its kept versions and drop it from the list. */
  function remove(id, note) {
    return serial(async () => {
      const current = await read(id)
      const reason = cleanNote(note)
      const at = new Date().toISOString()
      await keep(current)
      // The deletion itself is the newest kept entry, so the log says why it went.
      await keep({ ...current, updatedAt: at, changes: [...current.changes, { at, note: `删除：${reason}` }].slice(-MAX_CHANGES) })
      await rm(path.join(root, `${current.id}.md`), { force: true })
      await refresh().catch(cause => logger?.warn?.(`dsh-nightshift: 刷新常驻模板失败：${cause?.message ?? cause}`))
      return { ...summaryOf(current), deletedAt: at }
    })
  }

  return { dir: root, list, read, save, remove, refresh, memory: () => cache }
}
