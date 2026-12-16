import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import path from 'node:path'

import { writeAtomic } from './atomic.js'
import { checkDescription, checkShape, misfits, pieces } from './knowledge-sections.js'
import { fail } from './model.js'
import { namesIn } from './personal.js'

/**
 * The knowledge base: one file per entry. Documents use `<dir>/<id>.md`,
 * scripts use `<dir>/<id>.script.json`. An id is a path such as 「订单服务压测」 or
 * 「常驻/共享机器规矩」. The team service owns the entries; the plugin can
 * also use the same search and context builders on an immutable run snapshot.
 * A small front matter
 * holds the title, the description, when it last changed and the latest
 * change notes (JSON values), and the body is the entry itself.
 *
 * Entries under 常驻/ hold standing rules: their whole bodies go into every
 * Router's and Worker's context, the way CLAUDE.md does, and together stay
 * under MAX_PINNED characters. The rest are listed by title and description
 * and read when needed. The context provider is synchronous, so `memory()`
 * serves a cache refreshed at load, after each change and on every full list.
 *
 * Entries under scripts/ are reusable scripts. Their title is the file name;
 * notes and source are separate fields in the team store. Only the local
 * adapter writes runnable files. The Markdown view with code in the last
 * fence remains compatible with the Router and existing imports.
 *
 * An entry is changed whole (`body`) or in places (`edits`, each an
 * exact piece of the body replaced, the way an editor's find and replace
 * is), so a small change doesn't rewrite the rest.
 *
 * A change first copies the version it replaces to `.history/<id>/<at>.md`, so
 * a listed version can be read back; deleting keeps the last one there too.
 * Folders starting with a dot (`.history`, `.sync`) are never entries.
 *
 * `{个人:名称}` marks a value each person sets for themselves
 * (`personal.js`): entries keep the marks, a script's file is written with
 * this machine's values, and a save carrying one of them is refused.
 */

export const PINNED_DIR = '常驻'
export const SCRIPTS_DIR = 'scripts'
/** Wiki folders Nightshift's own collections sync (the job table, `ledger-sync.js`; settings, `servers.js`); never knowledge entries. */
export const SHARED_DIRS = ['特性', '目标', '作业', '不要的组合', '执行记录', '夜班设置']
export const isShared = id => SHARED_DIRS.includes(String(id).split('/')[0])
export const MAX_PINNED = 8_000
const MAX_ENTRIES = 500
const MAX_BODY = 100_000
const MAX_CHANGES = 20
const MAX_EDITS = 50
const RESERVED = new Set(['con', 'prn', 'aux', 'nul', ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap(n => [`com${n}`, `lpt${n}`])])
// No dots either: Wiki.js serves a path with a dot as a file, not a page.
const BAD_SEGMENT = /[\\:*?"<>|.\u0000-\u001f]/

/** An entry id: 1–4 path segments joined by `/`, each usable as a file name on every OS and as a wiki path. */
export function cleanId(value) {
  const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/\.md$/i, '').replace(/^\/+|\/+$/g, '')
  const segments = raw.split('/').map(segment => segment.trim())
  const bad = !raw || segments.length > 4 || segments.some(segment => !segment || segment.length > 100 || BAD_SEGMENT.test(segment) || RESERVED.has(segment.toLowerCase()))
  if (bad) throw fail('invalid-request', `条目「${value ?? ''}」不合法：写成「名称」或「目录/名称」，如「订单服务压测」「常驻/共享机器规矩」「scripts/ns_server_status」，不能含 \\ : * ? " < > | 和点`)
  return segments.join('/')
}

/**
 * The id a new entry gets: Wiki.js takes no spaces or dots in a page path, so
 * each run of them becomes one `-` (「订单服务 压测」 → 「订单服务-压测」).
 * Entries already here keep their ids.
 */
export function newId(value) {
  const raw = String(value ?? '').trim().replace(/\\/g, '/').replace(/\.md$/i, '')
  return cleanId(raw.split('/').map(segment => segment.trim().replace(/[\s.]+/g, '-')).join('/'))
}

export const isPinned = id => id.startsWith(`${PINNED_DIR}/`)
export const isScript = id => id.startsWith(`${SCRIPTS_DIR}/`)

const LANGUAGES = { py: 'python', sh: 'bash', bash: 'bash', js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', ps1: 'powershell', bat: 'bat', cmd: 'bat', rb: 'ruby', pl: 'perl', lua: 'lua', sql: 'sql', yaml: 'yaml', yml: 'yaml', json: 'json' }
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/

/** A script's file name, its entry's title: a plain name with a suffix, like ns_server_status.py. */
export function cleanScriptName(value) {
  const name = String(value ?? '').trim()
  if (!/^[^\\/:*?"<>|\u0000-\u001f\s][^\\/:*?"<>|\u0000-\u001f]{0,98}\.[0-9A-Za-z]{1,10}$/.test(name) || RESERVED.has(name.split('.')[0].toLowerCase())) {
    throw fail('invalid-request', `脚本条目的标题是它的文件名（如「ns_server_status.py」），「${name}」不行：要带后缀，不能含 \\ / : * ? " < > |`)
  }
  return name
}

/** A body's last fenced code block is the script; the text around it is its notes. Null when there is none. */
export function splitScript(body) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n')
  let open = null
  let last = null
  lines.forEach((line, index) => {
    const match = FENCE.exec(line)
    if (!match) return
    if (open) {
      if (match[1][0] === open.char && match[1].length >= open.length && !match[2].trim()) {
        last = { start: open.start, end: index }
        open = null
      }
    } else if (!(match[1][0] === '`' && match[2].includes('`'))) {
      open = { start: index, char: match[1][0], length: match[1].length }
    }
  })
  // An unclosed block runs to the end, as Markdown has it.
  if (open) last = { start: open.start, end: lines.length }
  if (!last) return null
  const code = lines.slice(last.start + 1, last.end).join('\n')
  const notes = [lines.slice(0, last.start).join('\n').trim(), lines.slice(last.end + 1).join('\n').trim()].filter(Boolean).join('\n\n')
  return { notes, code: code ? `${code}\n` : '' }
}

/** Notes and the script as one body, the script fenced longer than any fence inside it. */
export function composeScript(notes, name, code) {
  const text = String(code).replace(/\r\n/g, '\n')
  const longest = Math.max(0, ...(text.match(/^ {0,3}`{3,}/gm) ?? []).map(run => run.trim().length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  const suffix = name.split('.').at(-1).toLowerCase()
  const head = String(notes ?? '').trim()
  return `${head ? `${head}\n\n` : ''}${fence}${LANGUAGES[suffix] ?? suffix}\n${text && !text.endsWith('\n') ? `${text}\n` : text}${fence}\n`
}

/** A file to take a script from; Git Bash's /c/... works too. */
export async function readScriptFile(value) {
  let file = String(value ?? '').trim()
  if (process.platform === 'win32') file = file.replace(/^\/([A-Za-z])\//, '$1:/')
  if (!file || !path.isAbsolute(file)) throw fail('invalid-request', `file 要写脚本文件的完整路径，「${value ?? ''}」不是`)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (cause) {
    throw fail('invalid-request', `读不到 ${file}：${cause?.code ?? cause?.message ?? cause}`)
  }
  if (text.includes('\u0000')) throw fail('invalid-request', `${file} 不是文本文件，知识库只收文本脚本`)
  if (text.length > MAX_BODY) throw fail('invalid-request', `${file} 超过 ${MAX_BODY} 字`)
  return { name: path.basename(file), code: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text }
}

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

/**
 * The body with each edit made in turn, `{ old, new }`: `old` must be in it
 * exactly once, as given or with this machine's values turned back into the
 * entry's marks (the Router reads them filled in, `restore`), and `new`
 * takes its place, its values turned back the same way. One edit that
 * doesn't fit refuses them all, so an entry changed since it was read (on the
 * wiki, by a colleague) is never written over.
 */
export function applyEdits(body, edits, restore) {
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > MAX_EDITS) throw fail('invalid-request', `edits 是 1–${MAX_EDITS} 处修改的数组，每处 { old: 原文, new: 换成的 }`)
  let text = body
  edits.forEach((edit, index) => {
    const field = edits.length > 1 ? `edits 第 ${index + 1} 处` : 'edits'
    const old = String(edit?.old ?? '').replace(/\r\n/g, '\n')
    const next = restore(String(edit?.new ?? '').replace(/\r\n/g, '\n'))
    if (!old) throw fail('invalid-request', `${field}：old 写要改的原文，照 nightshift_knowledge_read 读到的抄`)
    const found = [old, restore(old)].map(piece => ({ piece, count: text.split(piece).length - 1 })).find(item => item.count > 0)
    if (!found) throw fail('invalid-state', `${field}：old 在正文里找不到（可能条目已被改过，比如同事在 wiki 上，或这次前面几处已经改了它）。先用 nightshift_knowledge_read 读现在的正文，照着抄原文，空格和换行也要一样`)
    if (found.count > 1) throw fail('invalid-request', `${field}：old 在正文里出现了 ${found.count} 次，多带几句前后文，让它只出现一次`)
    if (found.piece === next) throw fail('invalid-request', `${field}：old 和 new 一样，没有要改的`)
    const at = text.indexOf(found.piece)
    text = text.slice(0, at) + next + text.slice(at + found.piece.length)
  })
  return text
}

const cleanDescription = value => String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 1_000)

function parseChanges(value) {
  return Array.isArray(value)
    ? value.filter(item => item && typeof item.note === 'string').map(item => ({
        at: String(item.at ?? ''), note: item.note,
        ...(item.author ? { author: String(item.author) } : {}),
        ...(item.source ? { source: item.source } : {}),
      }))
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
    script: isScript(id),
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

const NO_PERSONAL = { fill: text => text, restore: text => text, refuseLeaks() {} }

export function createKnowledgeStore({ dir, logger, personal = NO_PERSONAL, materialize = true, snapshot = null }) {
  const root = path.resolve(dir)
  let queue = Promise.resolve()
  /** What `memory()` serves: pinned entries whole, the rest as a catalog, scripts with their files. */
  let cache = { pinned: [], catalog: [], scripts: [] }
  /** Old template ids → entry ids, for plans saved before the knowledge base. */
  let legacy = {}
  const listeners = new Set()
  const serial = operation => {
    const run = queue.then(operation)
    queue = run.catch(() => undefined)
    return run
  }
  // Team scripts have typed fields. Only the adapter to the existing Router
  // tools uses a fenced Markdown view. Legacy imports may still be Markdown.
  const scriptSuffix = '.script.json'
  const extension = id => !materialize && isScript(id) ? scriptSuffix : '.md'
  const fileOf = id => path.join(root, ...id.split('/')) + extension(id)
  const legacyOf = file => file.slice(0, -scriptSuffix.length) + '.md'
  const isVersion = name => name.endsWith('.md') || name.endsWith(scriptSuffix)
  function encode(record) {
    if (extension(record.id) === '.md') return serialize(record)
    const { title, description, updatedAt, changes } = record
    const { notes: body, code } = splitScript(record.body)
    return JSON.stringify({ title, description, updatedAt, changes, body, code }, null, 2) + '\n'
  }
  async function decode(id, file) {
    if (file.endsWith('.md')) return parse(id, await readFile(file, 'utf8'))
    let raw
    try { raw = await readFile(file, 'utf8') } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return parse(id, await readFile(legacyOf(file), 'utf8'))
    }
    const { title, description, updatedAt, changes, body, code } = JSON.parse(raw)
    return { id, title, description, updatedAt, changes: parseChanges(changes), pinned: false, script: true, body: composeScript(body, title, code) }
  }
  async function dropEntry(id) {
    const file = fileOf(id)
    if (file.endsWith(scriptSuffix)) await rm(legacyOf(file), { force: true })
    await rm(file, { force: true })
  }
  /** Where a script entry's runnable file sits: its folder, named by its title. */
  const scriptOf = record => path.join(root, ...record.id.split('/').slice(0, -1), record.title)
  const shown = file => file.split(path.sep).join('/')
  const historyDir = id => path.join(root, '.history', ...id.split('/'))
  const versionFile = (id, at) => path.join(historyDir(id), `${String(at).replace(/[^0-9A-Za-z]/g, '') || 'unknown'}${extension(id)}`)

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
      if (!entry.isFile()) continue
      const relative = path.relative(root, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join('/')
      const native = !materialize && isScript(relative) && relative.endsWith(scriptSuffix)
      if (!native && !relative.toLowerCase().endsWith('.md')) continue
      if (relative.split('/').some(segment => segment.startsWith('.')) || isShared(relative)) continue
      try {
        const id = cleanId(native ? relative.slice(0, -scriptSuffix.length) : relative)
        if (!found.includes(id)) found.push(id)
      } catch {
        logger?.warn?.(`dsh-nightshift: 知识库文件 ${relative} 的名称不合法，已跳过`)
      }
    }
    return found
  }

  /**
   * A script entry with its file: the path, and the file's code in place of
   * the entry's when someone edited the file by hand. A missing file reads as
   * the entry's code (the next refresh writes it back).
   */
  async function withScript(record) {
    if (!record.script || !materialize) return record
    cleanScriptName(record.title)
    const file = scriptOf(record)
    let code
    try {
      code = (await readFile(file, 'utf8')).replace(/\r\n/g, '\n')
    } catch (cause) {
      if (cause?.code !== 'ENOENT') throw cause
      return { ...record, file: shown(file), missing: true }
    }
    const parts = splitScript(record.body)
    if (parts && personal.fill(parts.code).trimEnd() === code.trimEnd()) return { ...record, file: shown(file) }
    // The file holds this machine's values where the entry has marks; they go back to marks.
    const restored = personal.restore(code, namesIn(parts?.code))
    return { ...record, file: shown(file), edited: true, body: composeScript(parts?.notes ?? record.body, record.title, restored) }
  }

  /** The entry's own file only, as saved; what a change keeps as the version it replaces. */
  async function stored(id) {
    return decode(id, fileOf(id))
  }

  /** The current version, or with `version` (an `updatedAt` from the change log) a kept earlier one. */
  async function read(value, { version } = {}) {
    let id = cleanId(value)
    if (Object.hasOwn(legacy, id)) id = cleanId(legacy[id])
    if (snapshot) {
      const item = snapshot.get(id)
      if (!item || (version && version !== item.updatedAt)) throw fail('unknown-entry', `知识库快照中没有「${id}」的指定版本`)
      return item
    }
    let current
    try {
      current = await withScript(await stored(id))
    } catch (cause) {
      if (cause?.code !== 'ENOENT') throw cause
      // A deleted entry can still be read at a kept version.
      if (!version) throw fail('unknown-entry', `知识库里没有「${id}」`)
    }
    if (current && (!version || version === current.updatedAt)) return current
    try {
      return await decode(id, versionFile(id, version))
    } catch (cause) {
      if (cause?.code === 'ENOENT') throw fail('unknown-entry', `「${id}」没有保留 ${version} 的版本`)
      throw cause
    }
  }

  /** Keep the version a change is about to replace; only the newest MAX_CHANGES stay. */
  async function keep(record) {
    const folder = historyDir(record.id)
    await mkdir(folder, { recursive: true })
    await writeAtomic(versionFile(record.id, record.updatedAt || new Date().toISOString()), encode(record))
    const kept = (await readdir(folder)).filter(isVersion).sort()
    await Promise.all(kept.slice(0, Math.max(0, kept.length - MAX_CHANGES)).map(name => rm(path.join(folder, name), { force: true })))
  }

  const temp = file => path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`)

  /**
   * A script's runnable file, from the entry's code: LF line ends (the scripts
   * go to Linux servers), CRLF for .bat / .cmd, executable where that exists.
   * `previous` is the file name it had, removed when the title changed.
   */
  async function writeScript(record, previous) {
    const parts = splitScript(record.body)
    if (!parts?.code.trim()) throw fail('invalid-request', `脚本条目「${record.id}」的正文里没有代码块：最后一个代码块就是脚本本身`)
    const file = scriptOf(record)
    const filled = personal.fill(parts.code)
    const code = /\.(bat|cmd)$/i.test(record.title) ? filled.replace(/\n/g, '\r\n') : filled
    await writeAtomic(file, code, temp(file))
    await chmod(file, 0o755).catch(() => undefined)
    if (previous && previous !== record.title) await rm(scriptOf({ ...record, title: previous }), { force: true })
  }

  /** A script entry's file name must be its own within its folder. */
  async function checkScriptName(record, previousId) {
    if (!record.script) return
    cleanScriptName(record.title)
    if (!splitScript(record.body)?.code.trim()) throw fail('invalid-request', '脚本正文缺少代码')
    const folder = record.id.split('/').slice(0, -1).join('/')
    for (const id of await ids()) {
      if (id === record.id || id === previousId || !isScript(id) || id.split('/').slice(0, -1).join('/').toLowerCase() !== folder.toLowerCase()) continue
      const other = await stored(id).catch(() => null)
      if (other?.title.toLowerCase() === record.title.toLowerCase()) throw fail('invalid-state', `「${id}」已经用了文件名 ${record.title}`)
    }
  }

  async function write(record, previous) {
    if (record.script && materialize) await writeScript(record, previous)
    const file = fileOf(record.id)
    await writeAtomic(file, encode(record), temp(file))
    if (file.endsWith(scriptSuffix)) await rm(legacyOf(file), { force: true })
    return summaryOf(record.script ? await withScript(record) : record)
  }

  async function readAll() {
    if (snapshot) return [...snapshot.values()]
    const records = []
    for (const id of await ids()) {
      try {
        records.push(await read(id))
      } catch (cause) {
        if (!materialize) throw fail('invalid-state', `知识库条目 ${id} 无法读取，请检查服务端数据，不能使用不完整的知识库`)
        logger?.warn?.(`dsh-nightshift: 知识库条目 ${id} 读取失败，已跳过：${cause?.message ?? cause}`)
      }
    }
    return records
  }

  function remember(records) {
    const sorted = [...records].sort((a, b) => a.id.localeCompare(b.id))
    cache = {
      pinned: sorted.filter(record => record.pinned).map(({ id, title, body }) => ({ id, title, body })),
      catalog: sorted.filter(record => !record.pinned && !record.script).map(({ id, title, description }) => ({ id, title, description })),
      scripts: sorted.filter(record => record.script).map(({ id, title, description, file }) => ({ id, title, description, file })),
    }
  }

  async function refresh() {
    const records = await readAll()
    remember(records)
    // A script file deleted by hand comes back from its entry.
    const missing = records.filter(record => record.missing)
    if (missing.length) {
      await serial(async () => {
        for (const record of missing) await writeScript(record).catch(cause => logger?.warn?.(`dsh-nightshift: 写回脚本 ${record.file} 失败：${cause?.message ?? cause}`))
      })
    }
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

  /** Full records that match the id, title, description or body, pinned first and then newest first. */
  async function find(query) {
    const records = await readAll()
    remember(records)
    const needle = String(query).trim().toLowerCase()
    return records
      .filter(record => !needle || [record.id, record.title, record.description, record.body].some(value => value.toLowerCase().includes(needle)))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt))
  }

  /**
   * Pinned first, then newest first; `query` matches the id, title, description or body.
   * `unfit` says how an entry doesn't read well yet (no description, a long body
   * not cut into sections), so the Router finds what to tidy without reading it.
   */
  async function list({ query = '' } = {}) {
    const needle = String(query).trim().toLowerCase()
    return (await find(query)).map(record => {
      const match = needle && [record.body, record.description, record.title, record.id].find(text => text.toLowerCase().includes(needle))
      return { ...summaryOf(record), unfit: unfitOf(record), ...(match ? { snippet: excerpt(match, needle) } : {}) }
    })
  }

  function unfitOf(record) {
    if (record.pinned) return []
    const notes = record.script ? splitScript(record.body)?.notes ?? '' : record.body
    return [...(record.description.trim() ? [] : ['没有说明']), ...misfits(notes).map(item => item.say)]
  }

  /** The text around a case-insensitive match, on one readable line. */
  function excerpt(value, needle) {
    const at = value.toLowerCase().indexOf(needle)
    if (at < 0) return ''
    const start = Math.max(0, at - 80)
    const end = Math.min(value.length, at + needle.length + 180)
    return `${start > 0 ? '…' : ''}${value.slice(start, end).replace(/\s+/g, ' ').trim()}${end < value.length ? '…' : ''}`
  }

  /** The pieces a body reads in (`knowledge-sections.js`); a script's notes, then its code. */
  function piecesOf(record) {
    if (!record.script) return pieces(record.body)
    const parts = splitScript(record.body)
    return [...pieces(parts?.notes ?? record.body), ...(parts?.code ? [{ name: '脚本代码', text: parts.code }] : [])]
  }

  /** Search full entries and say where each matched (in the body, which sections), with its surrounding text. */
  async function search(query) {
    const needle = String(query ?? '').trim()
    if (!needle) throw fail('invalid-request', 'query 不能为空：要列出全部条目用 nightshift_knowledge')
    const lowered = needle.toLowerCase()
    return (await find(needle)).map(record => {
      const fields = [
        { name: '路径', value: record.id },
        { name: '标题', value: record.title },
        { name: '说明', value: record.description },
      ].filter(field => field.value.toLowerCase().includes(lowered))
      const sections = piecesOf(record).filter(piece => piece.text.toLowerCase().includes(lowered))
      const shown = sections[0] ? sections[0].text : fields[0]?.value ?? ''
      return {
        ...summaryOf(record),
        matches: [...fields.map(field => field.name), ...(sections.length ? [`正文（${sections.map(piece => piece.name).join('、')}）`] : [])],
        sections: sections.map(piece => piece.name),
        excerpt: excerpt(shown, lowered),
      }
    })
  }

  /**
   * An entry the Router saves must read a piece at a time (`knowledge-sections.js`):
   * a description for the catalog, a long body (a script's notes) as overview and
   * sections. Standing rules are whole in every context and kept short by
   * their cap instead. A body written whole must fit; edits in places to an
   * entry that doesn't fit yet (from the wiki, or from before) only must not
   * make a new misfit, so a lesson can still be added to it.
   */
  function checkReadable(next, current, { describes = true, edited = false } = {}) {
    if (next.pinned) return
    if (!current || describes) checkDescription(next.description, { required: true })
    else if (!current.description.trim()) throw fail('invalid-request', `「${current.id}」还没有说明：这次一起给 description，一句话说明这个条目什么时候用，它列在上下文的知识库目录里`)
    const notes = record => (record.script ? splitScript(record.body)?.notes ?? '' : record.body)
    if (current && notes(next) === notes(current)) return
    checkShape(notes(next), current && edited ? notes(current) : null)
  }

  /** Pinned bodies together must fit; `next` replaces the entry with its id. */
  async function checkPinned(next, previousId) {
    if (!next.pinned) return
    const others = (await readAll()).filter(record => record.pinned && record.id !== next.id && record.id !== previousId)
    const total = others.reduce((sum, record) => sum + record.body.length, 0) + next.body.length
    if (total > MAX_PINNED) {
      throw fail('invalid-request', `常驻条目合计不能超过 ${MAX_PINNED} 字（这次保存后是 ${total} 字）。先精简，或者把只和某类工作有关的内容移到常驻/以外的条目`)
    }
  }

  /**
   * A script entry's body: `body` with a code block replaces the whole body;
   * without one it is the notes. The code comes from `file`, else from `body`,
   * else stays as it was.
   */
  function scriptBody(title, input, current, file) {
    const given = input.body === undefined ? null : String(input.body).replace(/\r\n/g, '\n')
    const parts = given === null ? null : splitScript(given)
    const before = current ? splitScript(current.body) : null
    const notes = given === null ? (before?.notes ?? '') : (parts ? parts.notes : given)
    const code = file?.code ?? parts?.code ?? before?.code ?? ''
    if (!code.trim()) throw fail('invalid-request', '脚本条目要有脚本：给 file（脚本文件的完整路径），或在 body 里用代码块写出脚本')
    return cleanBody(composeScript(notes, title, code))
  }

  /**
   * `entry` updates an existing entry with the fields given (`body` whole, or
   * `edits` in places); otherwise `path` creates one (with `title` and `body`). `file` takes a script from a file:
   * a new one goes to scripts/<its name without the suffix>, titled with its
   * file name. Every save records its `note`.
   */
  function save(input) {
    return serial(async () => {
      const now = new Date().toISOString()
      const change = { at: now, note: cleanNote(input?.note) }
      let file = input?.file ? await readScriptFile(input.file) : null
      const current = input?.entry ? await read(input.entry) : null
      // A copy of the script file has this machine's values where the entry has marks.
      if (file && current) file = { ...file, code: personal.restore(file.code, namesIn(splitScript(current.body)?.code)) }
      if (input?.edits !== undefined && input?.edits !== null) {
        if (!current) throw fail('invalid-request', 'edits 用来改已有条目的几处（给 entry）；新建条目给 body')
        if (input.body !== undefined) throw fail('invalid-request', 'edits 和 body 只给一个：改几处用 edits，整篇重写用 body')
        const names = namesIn(current.body)
        input = { ...input, body: applyEdits(current.body, input.edits, text => personal.restore(text, names)) }
      }
      personal.refuseLeaks(input?.title, input?.description, input?.body, file?.code)
      if (!current) {
        const id = newId(input?.path ?? (file ? `${SCRIPTS_DIR}/${file.name.replace(/\.[^.]*$/, '')}` : ''))
        if (file && !isScript(id)) throw fail('invalid-request', `脚本放在 ${SCRIPTS_DIR}/ 下，path 写成「${SCRIPTS_DIR}/名称」或者省略`)
        if (isShared(id)) throw fail('invalid-request', `${SHARED_DIRS.map(name => `${name}/`).join('、')} 是夜班的作业表和设置在 wiki 上的位置，知识库条目放在别处`)
        const existing = await ids()
        if (existing.length >= MAX_ENTRIES) throw fail('invalid-state', `知识库已有 ${MAX_ENTRIES} 个条目，请更新已有条目`)
        if (existing.includes(id)) throw fail('invalid-state', `「${id}」已存在；要改它就用 entry 更新`)
        const script = isScript(id)
        const title = script ? cleanScriptName(input.title ?? file?.name ?? id.split('/').at(-1)) : cleanTitle(input.title ?? id.split('/').at(-1))
        const created = {
          id,
          title,
          description: cleanDescription(input.description),
          pinned: isPinned(id),
          script,
          updatedAt: now,
          changes: [change],
          body: script ? scriptBody(title, input, null, file) : cleanBody(input.body),
        }
        checkReadable(created, null)
        await checkPinned(created)
        await checkScriptName(created)
        const saved = await write(created)
        changed('save')
        return saved
      }
      if (file && !current.script) throw fail('invalid-request', `「${current.id}」不是脚本条目，file 只用于 ${SCRIPTS_DIR}/ 下的条目`)
      if (input.title === undefined && input.description === undefined && input.body === undefined && !file) {
        throw fail('invalid-request', '更新条目至少需要 title、description、edits 或 body 之一（脚本条目也可以给 file）')
      }
      // A script keeps its file name unless a title is given.
      const title = input.title === undefined ? current.title : current.script ? cleanScriptName(input.title) : cleanTitle(input.title)
      const next = {
        ...current,
        title,
        description: input.description === undefined ? current.description : cleanDescription(input.description),
        body: current.script ? scriptBody(title, input, current, file) : input.body === undefined ? current.body : cleanBody(input.body),
        updatedAt: now,
        changes: [...current.changes, change].slice(-MAX_CHANGES),
      }
      checkReadable(next, current, { describes: input.description !== undefined, edited: input.edits !== undefined && input.edits !== null })
      await checkPinned(next)
      await checkScriptName(next)
      await keep(current.edited ? await stored(current.id) : current)
      const saved = await write(next, current.title)
      changed('save')
      return saved
    })
  }

  // One compare-and-write boundary for all team edits, including moves and restores.
  // No local file argument or client-supplied change log enters this path.
  function change(input, author) {
    return serial(async () => {
      const { action, entry, version, expected } = input
      if (materialize || !['save', 'delete', 'restore'].includes(action) || input.file !== undefined) throw fail('invalid-request', '无效的团队知识库操作')
      const source = entry ? cleanId(entry) : null
      if (!source && action !== 'save') throw fail('invalid-request', '请指定原条目')
      const id = action === 'save' && input.path !== undefined && input.path !== source ? newId(input.path) : source
      if (!id || isShared(id) || (source && isShared(source))) throw fail('invalid-request', '请指定有效的知识库路径')
      const existing = await ids()
      const current = source && existing.includes(source) ? await stored(source) : null
      if ((source && (!current && action !== 'restore' || expected !== (current?.updatedAt ?? ''))) || (!source && expected)) {
        throw fail('invalid-state', '条目已被更改或删除，请重新读取后再操作')
      }
      if (!current || source !== id) {
        if (existing.some(item => item.toLowerCase() === id.toLowerCase())) throw fail('invalid-state', `「${id}」已存在`)
        if (!current && existing.length >= MAX_ENTRIES) throw fail('invalid-state', `知识库已有 ${MAX_ENTRIES} 个条目`)
      }
      const moving = source && source !== id
      if (moving && isScript(source) !== isScript(id)) throw fail('invalid-request', '脚本与普通条目不能互相转换')
      if (action === 'restore' && !version) throw fail('invalid-request', '请选择恢复版本')
      const previous = action === 'restore' ? await read(source, { version }) : null
      const before = previous ?? current
      const note = cleanNote(input.note)
      const prefix = action === 'delete' ? '删除：' : previous ? `恢复 ${version}：` : moving ? `从 ${source} 移动：` : ''
      // Undoing a deletion must retain its author and note, even if the UI
      // asks for the version immediately before the deletion.
      let head = current
      if (!head && previous) {
        const latest = (await readdir(historyDir(source))).filter(isVersion).sort().at(-1)
        if (latest) head = await decode(source, path.join(historyDir(source), latest))
      }
      const at = new Date(Math.max(Date.now(), (Date.parse(before?.updatedAt) || 0) + 1, (Date.parse(head?.updatedAt) || 0) + 1)).toISOString()
      const evidence = previous ? previous.changes.find(item => item.at === previous.updatedAt)?.source : input.source
      const changes = [...(head?.changes ?? before?.changes ?? []), { at, note: prefix + note, author, ...(evidence ? { source: evidence } : {}) }].slice(-MAX_CHANGES)
      if (action === 'delete') {
        await keep(current)
        await keep({ ...current, updatedAt: at, changes })
        await dropEntry(id)
        return null
      }
      const fields = previous ?? input
      const script = isScript(id)
      const title = (script ? cleanScriptName : cleanTitle)(fields.title ?? before?.title ?? id.split('/').at(-1))
      let body = fields.body ?? before?.body
      if (script && !previous) {
        const parts = splitScript(before?.body)
        const code = input.code ?? parts?.code
        if (typeof code !== 'string' || !code.trim() || code.includes('\u0000')) throw fail('invalid-request', '脚本需要文本源码')
        body = composeScript(input.body ?? parts?.notes, title, code)
        if (splitScript(body)?.code.trimEnd() !== code.replace(/\r\n/g, '\n').trimEnd()) throw fail('invalid-request', '请闭合说明中的代码块')
      }
      const next = { id, title, script, pinned: isPinned(id), updatedAt: at, changes, body: cleanBody(body), description: cleanDescription(fields.description ?? before?.description) }
      checkReadable(next, current, { describes: fields.description !== undefined, edited: !!input.edited })
      await checkPinned(next, source)
      await checkScriptName(next, source)
      if (current) await keep(current)
      if (moving) {
        for (const item of changes.slice(0, -1)) {
          const old = await read(source, { version: item.at }).catch(error => {
            if (error.code !== 'unknown-entry') throw error
          })
          if (old) await keep({ ...old, id })
        }
      }
      await write(next)
      if (moving) {
        try { await dropEntry(source) } catch (cause) {
          await dropEntry(id)
          throw cause
        }
      }
      return stored(id)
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
      if (materialize && current.script) await rm(scriptOf(current), { force: true })
      changed('remove')
      return { ...summaryOf(current), deletedAt: at }
    })
  }

  /**
   * For the sync, which runs on the same queue as saves: every entry whole,
   * and writes that take the wiki's copy (kept versions and a change note
   * like any other change) or drop an entry the wiki deleted. `take` receives
   * the caller's expected local page hash and rechecks it under the store queue;
   * a mismatch returns null without writing.
   */
  const sync = {
    exclusive: operation => serial(operation),
    readAll,
    async take(id, { title, description, body }, note, expected) {
      let current = null
      try {
        current = await read(id)
      } catch (cause) {
        if (cause?.code !== 'unknown-entry') throw cause
      }
      // The caller's read is the version it means to replace; never write over a newer local edit.
      if (expected !== undefined && (current ? contentHash(current) : null) !== expected) return null
      const at = new Date().toISOString()
      const record = {
        id,
        title: String(title || id.split('/').at(-1)).trim().slice(0, 200),
        description: cleanDescription(description),
        pinned: isPinned(id),
        script: isScript(id),
        updatedAt: at,
        changes: [...(current?.changes ?? []), { at, note }].slice(-MAX_CHANGES),
        body: String(body ?? '').replace(/\r\n/g, '\n'),
      }
      // A page someone made under scripts/ on the wiki has to name its file and hold the script.
      await checkScriptName(record)
      if (current) await keep(current.edited ? await stored(id) : current)
      const saved = await write(record, current?.title)
      // The next sync compares against what reads back here.
      return { saved, record: record.script ? await read(id) : record }
    },
    async drop(id, note) {
      const current = await read(id)
      const at = new Date().toISOString()
      await keep(current)
      await keep({ ...current, updatedAt: at, changes: [...current.changes, { at, note }].slice(-MAX_CHANGES) })
      await rm(fileOf(id), { force: true })
      if (materialize && current.script) await rm(scriptOf(current), { force: true })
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
      const base = old.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim().slice(0, 100) || oldId
      let id = newId(pinned ? `${PINNED_DIR}/${base}` : base)
      if (taken.has(id)) id = newId(pinned ? `${PINNED_DIR}/${base}-${oldId}` : `${base}-${oldId}`)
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

  /**
   * Personal values changed (`apply` stores them): every script's file is
   * written again with them, a hand edit kept as it was.
   */
  function refill(apply) {
    return serial(async () => {
      const scripts = (await readAll()).filter(record => record.script)
      await apply()
      for (const record of scripts) await writeScript(record).catch(cause => logger?.warn?.(`dsh-nightshift: 写回脚本 ${record.file} 失败：${cause?.message ?? cause}`))
      remember(await readAll())
    })
  }

  /** The entries that mark personal values, with the names they mark. */
  async function usage() {
    return (await readAll())
      .map(record => ({ id: record.id, title: record.title, names: namesIn(`${record.title}\n${record.description}\n${record.body}`) }))
      .filter(entry => entry.names.length)
  }

  return {
    dir: root,
    list,
    search,
    read,
    save,
    change,
    remove,
    refresh,
    migrate,
    refill,
    usage,
    // Routers and Workers read the standing rules with this machine's values.
    memory: () => ({ ...cache, pinned: cache.pinned.map(item => ({ ...item, body: personal.fill(item.body) })) }),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    sync,
  }
}
