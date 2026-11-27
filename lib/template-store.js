import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename as renameFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

/**
 * Nightwatch's own Markdown prompt-template store.
 *
 * One template is one Markdown document under
 * `$DSH_HOME/nightwatch/memory/templates/<id>.md`. The plugin owns this data:
 * it never reads a user workspace, a `.claude` directory or another plugin's
 * memory, so a machine that only installed dsh-nightwatch can list, create,
 * read, update and rename templates.
 *
 * The stable id is the file name; the display name the user may change lives in
 * the front matter, so renaming never invalidates a plan that referenced the id.
 * The body stays an ordinary Markdown prompt — no parameters, no inheritance, no
 * override or composition engine.
 */

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
/** Generated ids always end in a hex suffix, so they can never be a device name. */
const DEVICE_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
])
const EXTENSION = '.md'
const MAX_NAME = 200
const MAX_DESCRIPTION = 1_000
/** One prompt is one document; a bigger body is a mistake, not a template. */
const MAX_BODY = 100_000
const MAX_TEMPLATES = 200
const MAX_SCAN = 200
const MAX_LIST = 50
const DEFAULT_LIST = 20

function error(code, message) {
  const value = new Error(message)
  value.code = code
  return value
}

/** A tool-facing summary: never the body. */
function summaryOf(record) {
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    bytes: record.bytes,
  }
}

function cleanName(value) {
  const name = String(value ?? '').trim()
  if (!name) throw error('invalid-request', '模板 name 不能为空')
  if (name.length > MAX_NAME) throw error('invalid-request', `模板 name 超过 ${MAX_NAME} 字符限制`)
  // The front matter is JSON-encoded, so this is a readability rule rather than
  // a safety one: a display name is one line.
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw error('invalid-request', '模板 name 不能包含换行或控制字符')
  }
  return name
}

function cleanDescription(value) {
  if (value === undefined || value === null) return ''
  const description = String(value).trim()
  if (description.length > MAX_DESCRIPTION) {
    throw error('invalid-request', `模板 description 超过 ${MAX_DESCRIPTION} 字符限制`)
  }
  return description
}

function cleanBody(value) {
  const body = String(value ?? '').replace(/\r\n/g, '\n')
  if (!body.trim()) throw error('invalid-request', '模板正文不能为空')
  if (body.length > MAX_BODY) throw error('invalid-request', `模板正文超过 ${MAX_BODY} 字符限制`)
  return body
}

function cleanId(value) {
  const id = String(value ?? '').trim()
  if (!ID_PATTERN.test(id) || DEVICE_NAMES.has(id)) {
    throw error('invalid-template-id', `模板 id「${id}」不合法：只能是小写字母、数字和连字符组成的文件名（不能是路径）`)
  }
  return id
}

/**
 * Decode one front-matter value.
 *
 * Values are written JSON-encoded, which is what keeps quotes, colons and
 * newlines from corrupting the document. A hand-edited plain value is accepted
 * verbatim instead of being treated as a broken template.
 */
function decodeValue(raw) {
  const value = String(raw ?? '').trim()
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value)
      if (typeof parsed === 'string') return parsed
    } catch {
      /* fall through to the literal value */
    }
  }
  return value
}

function isoOf(value, fallbackMs) {
  const parsed = Date.parse(String(value ?? ''))
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  const fallback = Number.isFinite(fallbackMs) ? fallbackMs : Date.now()
  return new Date(fallback).toISOString()
}

/**
 * Parse one template document.
 *
 * Returns `{ meta, body }` for a document with front matter and `null` for one
 * without, so the caller can fall back to the file name and mtime instead of
 * rejecting a hand-written file.
 */
function parseDocument(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!match) return null
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim()) continue
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    const key = line.slice(0, separator).trim()
    if (!key) continue
    meta[key] = decodeValue(line.slice(separator + 1))
  }
  return { meta, body: text.slice(match[0].length) }
}

/** Canonical on-disk form: JSON-encoded front matter, then the Markdown body. */
function encodeDocument(record) {
  const front = [
    '---',
    `name: ${JSON.stringify(record.name)}`,
    `description: ${JSON.stringify(record.description ?? '')}`,
    `createdAt: ${JSON.stringify(record.createdAt)}`,
    `updatedAt: ${JSON.stringify(record.updatedAt)}`,
    '---',
  ].join('\n')
  const body = String(record.body ?? '').endsWith('\n') ? record.body : `${record.body}\n`
  return `${front}\n${body}`
}

function slugify(name) {
  const ascii = String(name)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return `${ascii || 'template'}-${randomBytes(4).toString('hex')}`
}

function snippetOf(record, needle) {
  if (!needle) return ''
  const index = record.body.toLowerCase().indexOf(needle)
  if (index < 0) return ''
  const start = Math.max(0, index - 60)
  const end = Math.min(record.body.length, index + needle.length + 60)
  const text = record.body.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${text}${end < record.body.length ? '…' : ''}`
}

/**
 * @param dir - absolute directory that owns every template document.
 * @param logger - optional Host logger for unreadable files and cleanup warnings.
 */
export function createTemplateStore({ dir, logger }) {
  const root = path.resolve(dir)
  /** Every mutation is serialized: read-check-write must not interleave. */
  let queue = Promise.resolve()

  function serial(operation) {
    const run = queue.then(operation)
    queue = run.catch(() => undefined)
    return run
  }

  /** Resolve an id to a path, refusing anything that could leave the directory. */
  function fileFor(id) {
    const value = cleanId(id)
    const file = path.join(root, `${value}${EXTENSION}`)
    if (path.dirname(file) !== root) {
      throw error('invalid-template-id', `模板 id「${value}」解析到了模板目录之外`)
    }
    return file
  }

  async function writeAtomic(file, document) {
    await mkdir(root, { recursive: true })
    const tmp = path.join(root, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
    try {
      await writeFile(tmp, document, 'utf8')
      // Aliased on import: this module also declares the template `rename` API,
      // and a plain `rename` here would resolve to it instead of the fs call.
      await renameFile(tmp, file)
    } catch (cause) {
      try {
        await rm(tmp, { force: true })
      } catch (cleanupError) {
        logger?.warn?.(`dsh-nightwatch: 清理模板临时文件失败：${cleanupError?.message ?? cleanupError}`)
      }
      throw cause
    }
  }

  /** Template ids present on disk; unreadable or foreign files are ignored. */
  async function ids() {
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (cause) {
      if (cause?.code === 'ENOENT') return []
      throw error('internal', `模板目录读取失败：${cause?.message ?? cause}`)
    }
    const found = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(EXTENSION)) continue
      const id = entry.name.slice(0, -EXTENSION.length)
      if (!ID_PATTERN.test(id) || DEVICE_NAMES.has(id)) continue
      found.push(id)
      if (found.length >= MAX_SCAN) break
    }
    return found.sort()
  }

  async function readOne(id) {
    const file = fileFor(id)
    let raw
    let info
    try {
      raw = await readFile(file, 'utf8')
      info = await stat(file)
    } catch (cause) {
      if (cause?.code === 'ENOENT') throw error('unknown-template', `没有模板 ${id}`)
      throw error('internal', `模板 ${id} 读取失败：${cause?.message ?? cause}`)
    }
    const parsed = parseDocument(raw)
    const mtimeMs = info?.mtimeMs
    return {
      id,
      name: parsed?.meta?.name || id,
      description: parsed?.meta?.description || '',
      createdAt: isoOf(parsed?.meta?.createdAt, mtimeMs),
      updatedAt: isoOf(parsed?.meta?.updatedAt, mtimeMs),
      body: parsed ? parsed.body : String(raw).replace(/^\uFEFF/, ''),
      bytes: Buffer.byteLength(raw, 'utf8'),
    }
  }

  /** A timestamp that is never older than the previous one, even within one ms. */
  function nextTimestamp(previous) {
    const now = Date.now()
    const before = Date.parse(String(previous ?? ''))
    return new Date(Number.isFinite(before) && now <= before ? before + 1 : now).toISOString()
  }

  /**
   * Optimistic concurrency: an update/rename only lands on the exact revision the
   * caller read, so a Router that read a template and then raced another writer
   * is told to re-read instead of silently overwriting the newer body.
   */
  function assertRevision(record, expected) {
    const wanted = String(expected ?? '').trim()
    if (!wanted) {
      throw error('stale-template', `更新或改名需要 expectedUpdatedAt：请先用 nightwatch_template_read 读取模板「${record.name}」（${record.id}），当前 updatedAt 为 ${record.updatedAt}`)
    }
    if (wanted !== record.updatedAt) {
      throw error('stale-template', `模板「${record.name}」已被修改（当前 updatedAt ${record.updatedAt}，你手上的是 ${wanted}）；请重新读取再保存`)
    }
  }

  async function list({ query = '', limit = DEFAULT_LIST } = {}) {
    const all = await ids()
    const records = []
    for (const id of all) {
      try {
        records.push(await readOne(id))
      } catch (cause) {
        if (cause?.code === 'unknown-template') continue
        // One unreadable file must not hide every other template.
        logger?.warn?.(`dsh-nightwatch: 模板 ${id} 无法读取，已跳过：${cause?.message ?? cause}`)
      }
    }
    const needle = String(query ?? '').trim().toLowerCase()
    const matched = needle
      ? records.filter(record => [record.name, record.description, record.body]
        .some(text => String(text).toLowerCase().includes(needle)))
      : records
    matched.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
    const cap = Math.max(1, Math.min(Number(limit) || DEFAULT_LIST, MAX_LIST))
    const items = matched.slice(0, cap).map(record => ({ ...summaryOf(record), snippet: snippetOf(record, needle) }))
    return { items, total: records.length, matched: matched.length, truncated: matched.length > items.length }
  }

  async function read(id) {
    return serial(async () => {
      const record = await readOne(cleanId(id))
      return { ...summaryOf(record), body: record.body }
    })
  }

  /** Persist one record and report it with the byte count actually written. */
  async function writeRecord(record) {
    const document = encodeDocument(record)
    await writeAtomic(fileFor(record.id), document)
    return summaryOf({ ...record, bytes: Buffer.byteLength(document, 'utf8') })
  }

  async function create(input) {
    return serial(async () => {
      const name = cleanName(input?.name)
      const description = cleanDescription(input?.description)
      const body = cleanBody(input?.body)
      const existing = new Set(await ids())
      if (existing.size >= MAX_TEMPLATES) {
        throw error('template-limit', `模板数量已达上限 ${MAX_TEMPLATES} 份；请更新已有模板，而不是继续新建`)
      }
      let id = ''
      for (let attempt = 0; attempt < 5 && !id; attempt += 1) {
        const candidate = slugify(name)
        if (!existing.has(candidate)) id = candidate
      }
      if (!id) throw error('internal', '无法生成唯一的模板 id')
      const now = new Date().toISOString()
      const record = { id, name, description, createdAt: now, updatedAt: now, body }
      return writeRecord(record)
    })
  }

  /**
   * Update a template. Omitted fields keep their current value, so a rename is
   * an update with only `name` and an edit is an update with only `body`.
   */
  async function update(input) {
    const id = cleanId(input?.id ?? input?.templateId)
    return serial(async () => {
      const current = await readOne(id)
      assertRevision(current, input?.expectedUpdatedAt)
      const record = {
        id,
        name: input?.name === undefined ? current.name : cleanName(input.name),
        description: input?.description === undefined ? current.description : cleanDescription(input.description),
        createdAt: current.createdAt,
        updatedAt: nextTimestamp(current.updatedAt),
        body: input?.body === undefined ? current.body : cleanBody(input.body),
      }
      return writeRecord(record)
    })
  }

  /** Rename = change the display name only; the id and the body are kept. */
  async function rename(input) {
    const id = cleanId(input?.id ?? input?.templateId)
    return serial(async () => {
      const current = await readOne(id)
      assertRevision(current, input?.expectedUpdatedAt)
      const record = {
        id,
        name: cleanName(input?.name),
        description: input?.description === undefined ? current.description : cleanDescription(input.description),
        createdAt: current.createdAt,
        updatedAt: nextTimestamp(current.updatedAt),
        body: current.body,
      }
      return writeRecord(record)
    })
  }

  return {
    dir: root,
    list,
    read,
    create,
    update,
    rename,
  }
}
