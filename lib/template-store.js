import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { fail } from './model.js'

/**
 * The Router's own Markdown prompt templates, one file per template:
 * `<dir>/<id>.md` with a small JSON-valued front matter (name, description,
 * createdAt, updatedAt). The id is the file name and never changes; the name
 * is a free display label. Bodies are plain prompts: nothing parses, merges or
 * executes them.
 */

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
const RESERVED = new Set(['con', 'prn', 'aux', 'nul', ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap(n => [`com${n}`, `lpt${n}`])])
const MAX_TEMPLATES = 200
const MAX_BODY = 100_000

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
        meta[line.slice(0, at).trim()] = value.startsWith('"') ? JSON.parse(value) : value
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
    '---',
    body,
  ].join('\n')
}

const summaryOf = ({ body, ...rest }) => rest

export function createTemplateStore({ dir, logger }) {
  const root = path.resolve(dir)
  let queue = Promise.resolve()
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

  async function read(id) {
    const value = cleanId(id)
    try {
      return parse(value, await readFile(path.join(root, `${value}.md`), 'utf8'))
    } catch (cause) {
      if (cause?.code === 'ENOENT') throw fail('unknown-template', `没有模板 ${value}`)
      throw cause
    }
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

  /** Newest first; `query` matches name, description or body. */
  async function list({ query = '' } = {}) {
    const records = []
    for (const id of await ids()) {
      try {
        records.push(await read(id))
      } catch (cause) {
        logger?.warn?.(`dsh-nightshift: 模板 ${id} 读取失败，已跳过：${cause?.message ?? cause}`)
      }
    }
    const needle = String(query).trim().toLowerCase()
    return records
      .filter(record => !needle || [record.name, record.description, record.body].some(value => value.toLowerCase().includes(needle)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(summaryOf)
  }

  /** Create when `templateId` is omitted; otherwise update the given fields. */
  function save(input) {
    return serial(async () => {
      const now = new Date().toISOString()
      if (!input?.templateId) {
        const existing = await ids()
        if (existing.length >= MAX_TEMPLATES) throw fail('invalid-state', `模板已达上限 ${MAX_TEMPLATES} 份，请更新已有模板`)
        const slug = cleanName(input?.name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
        return write({
          id: `${slug || 'template'}-${randomBytes(4).toString('hex')}`,
          name: cleanName(input.name),
          description: String(input.description ?? '').trim().slice(0, 1_000),
          createdAt: now,
          updatedAt: now,
          body: cleanBody(input.body),
        })
      }
      const current = await read(input.templateId)
      if (input.name === undefined && input.description === undefined && input.body === undefined) {
        throw fail('invalid-request', '更新模板至少需要 name、description 或 body 之一')
      }
      return write({
        ...current,
        name: input.name === undefined ? current.name : cleanName(input.name),
        description: input.description === undefined ? current.description : String(input.description).trim().slice(0, 1_000),
        body: input.body === undefined ? current.body : cleanBody(input.body),
        updatedAt: now,
      })
    })
  }

  return { dir: root, list, read, save }
}
