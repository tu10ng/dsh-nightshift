import { readFile } from 'node:fs/promises'

import { writeAtomic } from './atomic.js'
import { fail } from './model.js'

/**
 * Personal settings: the places in the knowledge base where each person puts
 * their own value (an account, a password, a directory), marked
 * `{个人:名称}` in an entry or a script. The marks are what the knowledge
 * base and the wiki hold; the values are this machine's, in personal.json
 * next to the ledger (`{ values: { 名称: 值 } }`), set on the 夜班 page or by
 * the Router (nightshift_personal_save) and never synced. Routers and Workers read entries with the values filled in,
 * and a script's runnable file is written with them, so it runs as it is; a
 * mark with no value here stays as it is. A save that would carry a value
 * here into the knowledge base is refused (`leaked`), so a value never
 * reaches the wiki through an entry read with it filled in.
 */

const MARK = /\{\s*个人\s*:\s*([^{}\n]{1,50}?)\s*\}/g
const MAX_NAMES = 200
const MAX_VALUE = 2_000
/** Shorter values are too likely to be ordinary text to refuse a save over. */
const MIN_LEAK = 3

export const markOf = name => `{个人:${name}}`

/** The names marked in a text, in the order they first appear. */
export function namesIn(text) {
  return [...new Set([...String(text ?? '').matchAll(MARK)].map(match => match[1].trim()).filter(Boolean))]
}

export function createPersonal({ file, logger }) {
  let values = {}

  function parse(raw) {
    const result = {}
    for (const [key, value] of Object.entries(raw && typeof raw === 'object' ? raw : {}).slice(0, MAX_NAMES)) {
      const name = String(key).trim()
      const text = String(value ?? '').replace(/[\r\n]/g, '')
      if (!name || name.length > 50 || /[{}\n]/.test(name) || !text) continue
      result[name] = text.slice(0, MAX_VALUE)
    }
    return result
  }

  async function load() {
    try {
      values = parse(JSON.parse(await readFile(file, 'utf8'))?.values)
    } catch (cause) {
      if (cause?.code !== 'ENOENT') logger?.warn?.(`dsh-nightshift: 读取个人配置 ${file} 失败：${cause?.message ?? cause}`)
      values = {}
    }
  }

  /** Every mark with a value here gets it; the rest stay. */
  function fill(text) {
    return String(text ?? '').replace(MARK, (whole, name) => values[name.trim()] ?? whole)
  }

  /** The values of `names` back into marks, longest first, for a script file edited by hand. */
  function restore(text, names) {
    let result = String(text ?? '')
    const known = names.filter(name => values[name]).sort((a, b) => values[b].length - values[a].length)
    for (const name of known) result = result.split(values[name]).join(markOf(name))
    return result
  }

  /** The names whose values here appear in the texts. */
  function leaked(...texts) {
    const joined = texts.filter(text => typeof text === 'string').join('\n')
    return Object.entries(values).filter(([, value]) => value.length >= MIN_LEAK && joined.includes(value)).map(([name]) => name)
  }

  function refuseLeaks(...texts) {
    const names = leaked(...texts)
    if (names.length) {
      throw fail('invalid-request', `内容里有本机个人配置${names.map(name => `「${name}」`).join('')}的值：知识库同步给整个团队，这些地方写成 ${names.map(markOf).join('、')}，每个人用自己填的值`)
    }
  }

  /** `next` is the whole set of values (a name left out or empty is cleared). */
  async function set(next) {
    if (!next || typeof next !== 'object' || Array.isArray(next)) throw fail('invalid-request', 'values 是 { 名称: 值 }')
    const parsed = parse(next)
    await writeAtomic(file, `${JSON.stringify({ values: parsed }, null, 2)}\n`)
    values = parsed
  }

  /** Some values (the Router's): the names given are set, an empty value clears one; the rest stay. Returns the names set and cleared. */
  async function update(given) {
    if (!given || typeof given !== 'object' || Array.isArray(given) || !Object.keys(given).length) throw fail('invalid-request', 'values 是 { 名称: 值 }，至少一项')
    const next = { ...values }
    const set = []
    const cleared = []
    for (const [key, value] of Object.entries(given)) {
      // A name may come written as its mark.
      const name = String(key).trim().replace(/^\{\s*个人\s*:\s*([^{}\n]*?)\s*\}$/, '$1')
      if (!name || name.length > 50 || /[{}\n]/.test(name)) throw fail('invalid-request', `个人配置的名称「${key}」不合法：1–50 字，不含 { } 和换行，和知识库里 {个人:名称} 的名称一致`)
      const text = String(value ?? '').replace(/[\r\n]/g, '')
      if (text) {
        next[name] = text
        set.push(name)
      } else if (next[name] !== undefined) {
        delete next[name]
        cleared.push(name)
      }
    }
    await writeAtomic(file, `${JSON.stringify({ values: parse(next) }, null, 2)}\n`)
    values = parse(next)
    return { set, cleared }
  }

  /** For the page: every name marked in the knowledge base with the entries that use it, and the values here. */
  function view(usage) {
    const items = new Map()
    for (const entry of usage) {
      for (const name of entry.names) {
        if (!items.has(name)) items.set(name, { name, value: values[name] ?? '', entries: [] })
        items.get(name).entries.push({ id: entry.id, title: entry.title })
      }
    }
    // A value whose mark left the knowledge base stays until cleared.
    for (const [name, value] of Object.entries(values)) if (!items.has(name)) items.set(name, { name, value, entries: [] })
    return { file: file.split('\\').join('/'), items: [...items.values()] }
  }

  return {
    load,
    fill,
    restore,
    leaked,
    refuseLeaks,
    set,
    update,
    view,
    missing: text => namesIn(text).filter(name => !values[name]),
  }
}
