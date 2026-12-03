import { exec } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { writeAtomic } from './atomic.js'

/**
 * Which cards of which servers are free, for the shared page. Nothing about
 * the servers is built in: one command, set in servers.json by hand, prints
 * every server and its cards as JSON (`CONTRACT`), so the servers, their order
 * and their cards all come from it. The page only hides servers. The file is
 * read again on every read, so editing it needs no restart. The command
 * runs on the machine DSH runs on, only when the page asks (`force`: opening
 * 夜班, 刷新, or every `intervalSeconds` when that is set; 0, the default, is
 * never; the page's menu sets it); reads answer at once with the last result
 * (`pending` while a query is still out).
 *
 * `{knowledge}` in the command stands for the knowledge base's directory, so
 * a script kept there (`python {knowledge}/scripts/ns_server_status.py`) runs
 * the same way on every machine.
 *
 * servers.json: { command, intervalSeconds?, timeoutSeconds?, hidden[] }
 */

export const CONTRACT = `servers.json 的 command 只往标准输出打印一个 JSON 数组，每台服务器一项，按显示顺序：
[{"name": "190", "cards": [{"free": true}, {"free": false, "note": "pid 1234 张三"}]}, {"name": "199", "error": "连不上"}]
- name：服务器名称（必填）
- cards：每张卡一项，按卡的顺序；free 必填，label（卡名，默认序号）和 note（悬停说明）可选
- error：这台查不了时写原因，代替 cards
查询脚本收进知识库的 scripts/ 后，command 里用 {knowledge} 代表知识库目录，如 python {knowledge}/scripts/ns_server_status.py`

const MAX_SERVERS = 100
const MAX_CARDS = 64
const DEFAULTS = { command: '', intervalSeconds: 0, timeoutSeconds: 20, hidden: [] }

const clean = (value, max) => String(value ?? '').trim().slice(0, max)
const number = (value, min, max, fallback) => {
  const result = Number(value)
  return Number.isFinite(result) ? Math.min(Math.max(Math.round(result), min), max) : fallback
}

function parseConfig(input) {
  return {
    command: clean(input?.command, 4_000),
    intervalSeconds: Number(input?.intervalSeconds) > 0 ? number(input.intervalSeconds, 5, 86_400, 0) : 0,
    timeoutSeconds: number(input?.timeoutSeconds, 1, 300, DEFAULTS.timeoutSeconds),
    hidden: Array.isArray(input?.hidden) ? [...new Set(input.hidden.map(name => clean(name, 60)).filter(Boolean))] : [],
  }
}

/** The servers the command printed; the last line that parses wins, so a script may log before it. */
export function parseServers(stdout) {
  const text = String(stdout ?? '').trim()
  let list = null
  for (const candidate of [text, ...text.split(/\r?\n/).reverse()]) {
    try {
      const value = JSON.parse(candidate.trim())
      if (Array.isArray(value)) { list = value; break }
    } catch {
      /* try the next line */
    }
  }
  if (!list) throw new Error('输出不是 JSON 数组')
  const seen = new Set()
  return list.slice(0, MAX_SERVERS).flatMap(item => {
    const name = clean(item?.name, 60)
    if (!name || seen.has(name)) return []
    seen.add(name)
    if (!Array.isArray(item.cards)) return [{ name, cards: null, error: clean(item.error, 300) || '没有 cards' }]
    const bad = item.cards.findIndex(card => typeof card?.free !== 'boolean')
    if (bad >= 0) return [{ name, cards: null, error: `第 ${bad + 1} 张卡缺少 free（true / false）` }]
    return [{ name, error: '', cards: item.cards.slice(0, MAX_CARDS).map((card, index) => ({ free: card.free, label: clean(card.label, 20) || String(index), note: clean(card.note, 300) })) }]
  })
}

function run(command, timeoutMs) {
  return new Promise(resolve => {
    exec(command, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr: String(stderr ?? '').trim() })
    })
  })
}

export function createServers({ dir, knowledgeDir = '', logger }) {
  const file = path.join(dir, 'servers.json')
  let config = { ...DEFAULTS }
  /** The last query: { servers[], error, at }. */
  let last = null
  /** The query going on, so overlapping reads share it. */
  let refreshing = null

  async function load() {
    try {
      config = parseConfig(JSON.parse(await readFile(file, 'utf8')))
    } catch (cause) {
      if (cause?.code !== 'ENOENT') logger?.warn?.(`dsh-nightshift: servers.json 读取失败，按空配置处理：${cause?.message ?? cause}`)
      config = { ...DEFAULTS }
    }
  }

  async function query() {
    const command = config.command.replaceAll('{knowledge}', knowledgeDir.split(path.sep).join('/'))
    const { error, stdout, stderr } = await run(command, config.timeoutSeconds * 1000)
    if (error) {
      const reason = error.killed ? `超过 ${config.timeoutSeconds} 秒没有返回` : `退出码 ${error.code ?? '?'}${stderr ? `：${stderr.slice(0, 300)}` : ''}`
      return { servers: last?.servers ?? [], error: reason, at: Date.now() }
    }
    try {
      return { servers: parseServers(stdout), error: '', at: Date.now() }
    } catch (cause) {
      return { servers: last?.servers ?? [], error: `${cause.message}${stderr ? `；标准错误：${stderr.slice(0, 200)}` : ''}`, at: Date.now() }
    }
  }

  /** Query, when asked (`force`) or when there is no result yet. */
  function refresh({ force = false } = {}) {
    if (refreshing) return
    if (!force && last) return
    if (!config.command) return
    refreshing = query()
      .then(result => { last = result })
      .finally(() => { refreshing = null })
  }

  function view() {
    const hidden = new Set(config.hidden)
    return {
      configured: Boolean(config.command),
      intervalSeconds: config.intervalSeconds,
      pending: refreshing !== null,
      error: last?.error ?? '',
      at: last?.at ?? null,
      servers: (last?.servers ?? []).map(server => ({ ...server, hidden: hidden.has(server.name) })),
      contract: CONTRACT,
      file,
    }
  }

  /** Write some fields into servers.json, leaving the rest of the file as it is. */
  async function patch(fields) {
    let raw = {}
    try {
      raw = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      /* no file yet */
    }
    const next = { ...raw, ...fields }
    await writeAtomic(file, `${JSON.stringify(next, null, 2)}
`)
    config = parseConfig(next)
    return view()
  }

  return {
    load,
    /** The page's read: returns the last result right away, starting a query with `force` or when there is none. */
    async read({ force = false } = {}) {
      await load()
      refresh({ force })
      return view()
    },
    /** Hide or show one server. */
    setHidden(name, hidden) {
      const target = clean(name, 60)
      const set = new Set(config.hidden)
      if (hidden) set.add(target)
      else set.delete(target)
      return patch({ hidden: [...set] })
    },
    /** How often the page refreshes on its own; 0 is never. */
    setInterval(seconds) {
      return patch({ intervalSeconds: Number(seconds) > 0 ? number(seconds, 5, 86_400, 0) : 0 })
    },
  }
}
