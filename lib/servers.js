import { exec } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'

import { writeAtomic } from './atomic.js'
import { composeScript, contentHash, splitScript } from './knowledge-store.js'
import { fail } from './model.js'

/**
 * Which cards of which servers are free, for the shared page. Nothing about
 * the servers is built in: one command prints every server and its cards as
 * JSON (`CONTRACT`), so the servers, their order and their cards all come
 * from it. The command runs on the machine DSH runs on, only when the page
 * asks (`force`: opening 夜班, 刷新, or every `intervalSeconds` when that is
 * set; 0, the default, is never); reads answer at once with the last result
 * (`pending` while a query is still out).
 *
 * The settings come in two parts:
 * - the team's: the command and its timeout, in servers-shared.json, a copy of
 *   the wiki page `夜班设置/服务器` lined up by the knowledge sync (`collection`),
 *   so one person sets it and every machine has it. The page sets it too.
 * - this machine's: servers.json, `{ intervalSeconds, hidden[], approved }`,
 *   kept by the page. A `command` or `timeoutSeconds` written in it by hand
 *   overrides the team's, for trying a command out here.
 *
 * The team's command runs on everyone's machine, so one that came from the
 * wiki runs only once this machine agreed to it (`approved` holds the
 * command agreed to; one set from this page is agreed to). Both files are read
 * again on every read, so editing them needs no restart.
 *
 * `{knowledge}` in the command stands for the knowledge base's directory, so
 * a script kept there (`python {knowledge}/scripts/ns_server_status.py`) runs
 * the same way on every machine.
 */

export const CONTRACT = `查询命令只往标准输出打印一个 JSON 数组，每台服务器一项，按显示顺序：
[{"name": "190", "cards": [{"free": true}, {"free": false, "note": "pid 1234 张三"}]}, {"name": "199", "error": "连不上"}]
- name：服务器名称（必填）
- cards：每张卡一项，按卡的顺序；free 必填，label（卡名，默认序号）和 note（悬停说明）可选
- error：这台查不了时写原因，代替 cards
查询脚本收进知识库的 scripts/ 后，命令里用 {knowledge} 代表知识库目录，如 python {knowledge}/scripts/ns_server_status.py`

/** The wiki page holding the team's settings; `夜班设置/` is Nightshift's own folder on the wiki. */
export const SERVERS_PAGE = '夜班设置/服务器'

const MAX_SERVERS = 100
const MAX_CARDS = 64
const MAX_COMMAND = 4_000
const DEFAULT_TIMEOUT = 20
const PAGE_HINT = '> 夜班「服务器」卡片的查询设置，团队共用：每台电脑都按这条命令查服务器和卡的状态。命令在各人自己的电脑上运行，所以改了以后，每个人在夜班页面上确认一次才会运行。最下面的代码块是设置（command 查询命令，timeoutSeconds 超时秒数），改的时候要守 JSON 格式。'
const DATA_HEADING = '## 设置（夜班读这一块）'

const clean = (value, max) => String(value ?? '').trim().slice(0, max)
const number = (value, min, max, fallback) => {
  const result = Number(value)
  return Number.isFinite(result) ? Math.min(Math.max(Math.round(result), min), max) : fallback
}
const has = (input, key) => input?.[key] !== undefined && input[key] !== null && input[key] !== ''

/** servers.json: what is unset stays unset, so the team's settings show through. */
function parseLocal(input) {
  return {
    command: clean(input?.command, MAX_COMMAND),
    timeoutSeconds: has(input, 'timeoutSeconds') ? number(input.timeoutSeconds, 1, 300, DEFAULT_TIMEOUT) : null,
    intervalSeconds: Number(input?.intervalSeconds) > 0 ? number(input.intervalSeconds, 5, 86_400, 0) : 0,
    hidden: Array.isArray(input?.hidden) ? [...new Set(input.hidden.map(name => clean(name, 60)).filter(Boolean))] : [],
    approvedFor: input?.approvedFor,
    approved: typeof input?.approved === 'string' ? input.approved : null,
  }
}

/** The team's settings, from servers-shared.json, the page or the wiki. */
export { parseShared as parseServerSettings }
function parseShared(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('invalid-request', '设置要是一个 JSON 对象：{ "command": "…", "timeoutSeconds": 20 }')
  if (input.command !== undefined && typeof input.command !== 'string') throw fail('invalid-request', 'command 要是字符串')
  if (String(input.command ?? '').length > MAX_COMMAND) throw fail('invalid-request', `command 最长 ${MAX_COMMAND} 个字符`)
  if (has(input, 'timeoutSeconds') && !Number.isFinite(Number(input.timeoutSeconds))) throw fail('invalid-request', 'timeoutSeconds 要是秒数')
  return { command: clean(input.command, MAX_COMMAND), timeoutSeconds: number(input.timeoutSeconds, 1, 300, DEFAULT_TIMEOUT) }
}

/** The team's settings as their wiki page: drawn from the settings alone, so it reads the same each time. */
export function serversPage(shared) {
  return {
    id: SERVERS_PAGE,
    title: '服务器查询',
    description: shared.command ? `查询命令：${shared.command.split('\n')[0].slice(0, 150)}` : '还没设查询命令',
    body: [
      PAGE_HINT,
      '',
      '## 查询命令要输出什么',
      '',
      CONTRACT,
      '',
      DATA_HEADING,
      '',
      composeScript('', 'data.json', `${JSON.stringify(shared, null, 2)}\n`),
    ].join('\n'),
  }
}

function parseServersPage(page) {
  const parts = splitScript(page.body)
  if (!parts?.code.trim()) throw fail('invalid-request', '页面最后没有设置的代码块')
  let data
  try {
    data = JSON.parse(parts.code)
  } catch (cause) {
    throw fail('invalid-request', `设置的代码块不是合法的 JSON：${cause.message}`)
  }
  return parseShared(data)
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

export function createServers({ dir, knowledgeDir = '', logger, client, personal }) {
  const file = path.join(dir, 'servers.json')
  const sharedFile = path.join(dir, 'servers-shared.json')
  let local = parseLocal({})
  /** The team's settings, or null when there are none yet. */
  let shared = null
  let sharedVersion = null
  const connection = () => client?.view().connectionId ?? ''
  const approvedHere = () => !client || local.approvedFor === connection()
  const versionFor = version => connection() ? `${connection()}:${version}` : version
  /** The last query: { command, servers[], error, at }. */
  let last = null
  /** The query going on, so overlapping reads share it. */
  let refreshing = null
  /** Writes to the team's settings, from the page or the sync, one at a time. */
  let queue = Promise.resolve()
  const exclusive = operation => {
    const next = queue.then(operation, operation)
    queue = next.catch(() => {})
    return next
  }

  async function readRaw(target) {
    try {
      return JSON.parse(await readFile(target, 'utf8'))
    } catch (cause) {
      if (cause?.code === 'ENOENT') return null
      throw cause
    }
  }

  async function load({ remote = true } = {}) {
    try {
      local = parseLocal(await readRaw(file))
    } catch (cause) {
      logger?.warn?.(`dsh-nightshift: servers.json 读取失败，按空配置处理：${cause?.message ?? cause}`)
      local = parseLocal({})
    }
    if (client) {
      if (!remote) return
      const result = await client.call('settings', 'read', { kind: 'servers' })
      shared = result.shared ? parseShared(result.shared) : null
      sharedVersion = versionFor(result.version)
      return
    }
    try {
      const raw = await readRaw(sharedFile)
      shared = raw ? parseShared(raw) : null
    } catch (cause) {
      logger?.warn?.(`dsh-nightshift: servers-shared.json 读取失败，按没有团队设置处理：${cause?.message ?? cause}`)
      shared = null
    }
  }

  /**
   * Once at start: a command in servers.json from before the settings were
   * shared becomes the team's, if there are none here yet. Should the wiki
   * already have different ones, the sync reports a conflict to pick a side.
   */
  async function migrate() {
    if (client) return
    const raw = await readRaw(file).catch(() => null)
    if (!clean(raw?.command, MAX_COMMAND) || (await readRaw(sharedFile).catch(() => ({})))) return
    const moved = parseShared({ command: raw.command, timeoutSeconds: raw.timeoutSeconds })
    const { command: _command, timeoutSeconds: _timeout, ...rest } = raw
    await writeAtomic(sharedFile, `${JSON.stringify(moved, null, 2)}\n`)
    await writeAtomic(file, `${JSON.stringify({ ...rest, approved: moved.command }, null, 2)}\n`)
    logger?.info?.('dsh-nightshift: servers.json 里的查询命令改为团队共用，下次同步放到 wiki')
  }

  /** The command in effect, where it comes from, and whether this machine may run it. */
  function effective() {
    if (local.command) return { command: local.command, timeoutSeconds: local.timeoutSeconds ?? shared?.timeoutSeconds ?? DEFAULT_TIMEOUT, source: 'local', runnable: true }
    const timeoutSeconds = local.timeoutSeconds ?? shared?.timeoutSeconds ?? DEFAULT_TIMEOUT
    if (shared?.command) return { command: shared.command, timeoutSeconds, source: 'shared', runnable: approvedHere() && local.approved === shared.command }
    return { command: '', timeoutSeconds, source: null, runnable: false }
  }

  /** The last result, if it came from the command in effect now. */
  const lastResult = () => (last && last.connection === connection() && last.command === effective().command ? last : null)

  async function query({ command, timeoutSeconds }) {
    const { error, stdout, stderr } = await run(command.replaceAll('{knowledge}', (typeof knowledgeDir === 'function' ? knowledgeDir() : knowledgeDir).split(path.sep).join('/')), timeoutSeconds * 1000)
    const before = lastResult()?.servers ?? []
    if (error) {
      const reason = error.killed ? `超过 ${timeoutSeconds} 秒没有返回` : `退出码 ${error.code ?? '?'}${stderr ? `：${stderr.slice(0, 300)}` : ''}`
      return { command, servers: before, error: reason, at: Date.now() }
    }
    try {
      return { command, servers: parseServers(stdout), error: '', at: Date.now() }
    } catch (cause) {
      return { command, servers: before, error: `${cause.message}${stderr ? `；标准错误：${stderr.slice(0, 200)}` : ''}`, at: Date.now() }
    }
  }

  /** Query, when asked (`force`) or when there is no result yet, and only a command this machine may run. */
  function refresh({ force = false } = {}) {
    if (refreshing) return
    if (!force && lastResult()) return
    const current = effective()
    if (!current.command || !current.runnable) return
    const id = connection()
    refreshing = query(current)
      .then(result => { last = { ...result, connection: id } })
      .finally(() => { refreshing = null })
  }

  function view() {
    const hidden = new Set(local.hidden)
    const current = effective()
    const result = lastResult()
    return {
      configured: Boolean(current.command),
      source: current.source,
      command: current.command,
      timeoutSeconds: current.timeoutSeconds,
      shared,
      // The team's command waiting for this machine's go-ahead; `first` when none was agreed to before.
      approval: current.source === 'shared' && !current.runnable ? { command: current.command, first: !local.approved } : null,
      intervalSeconds: local.intervalSeconds,
      pending: refreshing !== null,
      error: result?.error ?? '',
      at: result?.at ?? null,
      servers: (result?.servers ?? []).map(server => ({ ...server, hidden: hidden.has(server.name) })),
      contract: CONTRACT,
      file,
      sharedVersion,
      canEditShared: !client || client.view().role === 'admin',
    }
  }

  /** Write some fields into servers.json, leaving the rest of the file as it is. */
  async function patch(fields) {
    const next = { ...((await readRaw(file).catch(() => null)) ?? {}), ...fields }
    await writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`)
    local = parseLocal(next)
  }

  async function writeShared(next, expectedVersion = sharedVersion) {
    if (client) {
      personal?.refuseLeaks(next.command)
      const id = connection()
      if (id && !expectedVersion?.startsWith?.(`${id}:`)) throw fail('invalid-state', '团队连接已更改，请重新打开设置再保存')
      const result = await client.call('settings', 'save', { kind: 'servers', shared: next, expectedVersion: id ? expectedVersion.slice(id.length + 1) : expectedVersion }, id || undefined)
      shared = parseShared(result.shared)
      sharedVersion = versionFor(result.version)
      return
    }
    if (next) await writeAtomic(sharedFile, `${JSON.stringify(next, null, 2)}\n`)
    else await rm(sharedFile, { force: true })
    shared = next
  }

  /** A write from the sync goes ahead only if the settings are still what the sync read (`expected`, a page hash or null). */
  const unchanged = expected => expected === undefined || (shared ? contentHash(serversPage(shared)) : null) === expected

  /** The team's settings as a collection for the knowledge sync: the one page `SERVERS_PAGE`. */
  const collection = {
    owns: id => id === SERVERS_PAGE,
    appendOnly: false,
    exclusive,
    changed: () => {},
    async items() {
      await load()
      return shared ? [serversPage(shared)] : []
    },
    async take(_id, page, _note, expected) {
      const next = parseServersPage(page)
      await load()
      if (!unchanged(expected)) return null
      await writeShared(next)
      return serversPage(next)
    },
    async drop(_id, _note, expected) {
      await load()
      if (!unchanged(expected)) return null
      await writeShared(null)
      return true
    },
  }

  return {
    load: () => load({ remote: false }),
    refresh: () => exclusive(load),
    migrate,
    collection,
    /** The page's read: returns the last result right away, starting a query with `force` or when there is none. */
    async read({ force = false } = {}) {
      await exclusive(load)
      refresh({ force })
      return view()
    },
    /** Hide or show one server. */
    async setHidden(name, hidden) {
      await load()
      const target = clean(name, 60)
      const set = new Set(local.hidden)
      if (hidden) set.add(target)
      else set.delete(target)
      await patch({ hidden: [...set] })
      return view()
    },
    /** How often the page refreshes on its own; 0 is never. */
    async setInterval(seconds) {
      await load()
      await patch({ intervalSeconds: Number(seconds) > 0 ? number(seconds, 5, 86_400, 0) : 0 })
      return view()
    },
    /** Set the team's settings from the page; the command set here is agreed to here. */
    setShared(input) {
      const next = parseShared(input)
      return exclusive(async () => {
        await writeShared(next, input.expectedVersion ?? null)
        await patch({ approved: next.command, approvedFor: connection() })
        refresh({ force: true })
        return view()
      })
    },
    /** Agree to run the team's command on this machine: the one the page showed, so a newer one is asked about again. */
    async approve(command) {
      await load()
      if (!shared?.command || shared.command !== command) throw fail('invalid-state', '团队的查询命令又改了，请重新看一下再确认')
      await patch({ approved: command, approvedFor: connection() })
      refresh({ force: true })
      return view()
    },
  }
}
