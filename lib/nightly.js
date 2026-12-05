import { exec } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'

import { writeAtomic } from './atomic.js'
import { composeScript, contentHash, splitScript } from './knowledge-store.js'
import { fail } from './model.js'
import { parseScope, sameScope, scopeInput, scopeText } from './scope.js'

/**
 * 夜航: the team's jobs run at night on one machine, picked by what changed.
 *
 * Every evening (`prepareAt`, or 「现在生成」 on the page) the runner machine
 * asks the PR query command for the PRs merged since the listed jobs were last
 * tested, opens a 夜航 Session and hands its Router the list, the PRs and the
 * machines free tonight. The Router judges which jobs the PRs touch and writes
 * the plan: a task per job that runs (with `why`), the others in `notRun`. The
 * user looks at it on the 夜航 page and adjusts it there (jobs out, jobs in,
 * the machines), each change only noted until they hand them all to the
 * Router at once; the Router updates the plan in one go, and the user
 * confirms. At `startAt` the runner tells the Router to begin. The framework
 * judges nothing about impact; it holds the Router to the list, the machines
 * and the user's changes (`checkNightPlan`) and runs the clock.
 *
 * The settings come in two parts, as the server strip's do:
 * - the team's: nightly-shared.json, a copy of the wiki page `夜班设置/夜航`
 *   lined up by the knowledge sync (`collection`): which machine runs it
 *   (`runner`, user@host), when, the default machines, the PR query command
 *   and the list of jobs, each `always` (每晚必跑) or `changed` (有改动才跑).
 * - this machine's: nightly.json, `{ approved, nights[] }`: the PR command
 *   agreed to here (one from the wiki runs only after 运行 on the runner) and
 *   the nights prepared here, each with its Session and the PRs it was given.
 *
 * Anyone may also make a night by hand (`kind: 'manual'`): 创建夜航 on the job
 * table (or 新建夜航 on the page) starts a draft on the 夜航 page, kept in
 * nightly.json, where the user edits the jobs, what each tests, their other
 * inputs, the machines and when it runs (a time, or as soon as it is
 * confirmed); 让 Router 出计划 makes it a night. No PRs and no list: every
 * picked job runs (mode `picked`). It is adjusted, confirmed and started the
 * same way, on the machine that made it.
 *
 * A machine has one night under way at a time (`underWay`): the draft, or a
 * night (tonight's or one made by hand) not done and not given up (放弃).
 * 创建夜航 then adds its jobs to that one (to the draft, or noted as 加上 on a
 * night not started) instead of making a second, and tonight's isn't
 * prepared while a night made by hand is under way.
 */

export const NIGHTLY_PAGE = '夜班设置/夜航'

export const PR_CONTRACT = `PR 查询命令只往标准输出打印一个 JSON 数组，每个合入的 PR 一项（gh pr list --json 的输出可以直接用）：
[{"number": 231, "title": "订单查询加缓存", "author": {"login": "wang"}, "mergedAt": "2026-12-05T02:12:00Z", "baseRefName": "main", "url": "https://…", "mergeCommit": {"oid": "a1b2c3d…"}, "files": [{"path": "orders/query.js"}]}]
- author、mergeCommit、files 也可以直接写成字符串（"wang"、"a1b2c3d…"、["orders/query.js"]）；查几个仓库时每项加 "repo": "组织/仓库"
- 命令里的 {since} 会换成查询的起点（ISO 时间，如 2026-12-04T10:00:00Z），只列这之后合入的；{knowledge} 代表知识库目录
例：gh pr list -R 组织/仓库 --state merged --search "merged:>={since}" --limit 200 --json number,title,author,mergedAt,baseRefName,url,mergeCommit,files`

const MODES = { always: '每晚必跑', changed: '有改动才跑' }
const MAX_JOBS = 200
const MAX_MACHINES = 100
const MAX_COMMAND = 4_000
const MAX_PRS = 300
const MAX_FILES = 60
const MAX_NIGHTS = 60
const DEFAULT_TIMEOUT = 60
/** How far back the PRs go for a job never tested, and at most. */
const FIRST_LOOKBACK_MS = 14 * 86_400_000
const MAX_LOOKBACK_MS = 30 * 86_400_000
/** A confirmed night starts on its own within this long after `startAt`; later it waits for 现在开始. */
const START_WINDOW_MS = 2 * 3_600_000
/** A night stays 「今晚」 this long after its start time (or after it was prepared, with none). */
const NIGHT_SPAN_MS = 14 * 3_600_000
const TICK_MS = 30_000
/** A night made by hand stays a card this long after it ran, then goes to the nights before. */
const MANUAL_SHOWN_MS = 6 * 3_600_000
const PAGE_HINT = '> 夜班「夜航」的设置，团队共用：执行机每天按这里的时间生成当晚的计划，确认后到点开跑。PR 查询命令在执行机上运行，改了以后要在执行机的夜班页面上确认一次才会运行。最下面的代码块是设置，夜班只读那一块，改的时候要守 JSON 格式；上面的概要和名单是照它写的，改它们不起作用。'
const DATA_HEADING = '## 设置（夜班读这一块）'

export const DEFAULTS = { runner: '', prepareAt: '18:00', startAt: '22:00', machineFeature: '机器', machines: [], prCommand: '', prTimeoutSeconds: DEFAULT_TIMEOUT, jobs: [] }

const clean = (value, max) => String(value ?? '').trim().slice(0, max)
const two = value => String(value).padStart(2, '0')
const has = (input, key) => input?.[key] !== undefined && input[key] !== null && input[key] !== ''
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

/** A day on this machine's clock, YYYY-MM-DD. */
export function localDate(at) {
  const date = new Date(at)
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
}

/** `time` (HH:MM) on the day `date` (YYYY-MM-DD), local. */
function atTime(date, time, plusDays = 0) {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  return new Date(year, month - 1, day + plusDays, hour, minute).getTime()
}

/** The first `time` after `after`. */
function nextAt(after, time) {
  const today = atTime(localDate(after), time)
  return today > after ? today : atTime(localDate(after), time, 1)
}

const hhmm = at => { const date = new Date(at); return `${two(date.getHours())}:${two(date.getMinutes())}` }
const dayLabel = date => { const [year, month, day] = date.split('-').map(Number); return `${month}月${day}日 周${WEEKDAYS[new Date(year, month - 1, day).getDay()]}` }
const stamp = at => { const date = new Date(at); return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${hhmm(at)}` }

function parseTime(value, field) {
  const result = clean(value, 5)
  if (result && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(result)) throw fail('invalid-request', `${field} 写成 HH:MM，如 22:00`)
  return result
}

/** The machines a value names: 192+194, 192、194, 192 194 all name two. */
export function machineTokens(value) {
  return String(value ?? '').split(/[\s+,，、;；/]+/).map(item => item.trim()).filter(Boolean)
}

/**
 * What keeps a 夜航 plan from being confirmed or run: a task given a machine
 * outside tonight's, a listed job neither planned nor said why not, a job
 * that runs every night left out by the Router, and the user's changes the
 * plan doesn't follow (a job they took out still in it, one they added not,
 * a job tested more or less than they picked).
 * A job the user took out needs no reason. Empty when it is fine.
 */
export function checkNightPlan(plan, night) {
  if (!plan || !night) return []
  const problems = []
  const pool = new Set(night.machines)
  for (const task of plan.tasks) {
    const outside = machineTokens(task.inputs?.[night.machineFeature]).filter(name => !pool.has(name))
    const named = task.job ? `${task.job.name}${task.job.conditions?.length ? `（${task.job.conditions.map(item => item.value).join(' · ')}）` : ''}` : task.title
    if (outside.length > 0) problems.push(`「${named}」的${night.machineFeature}用了 ${outside.join('、')}，不在今晚的机器（${night.machines.join('、') || '无'}）里`)
  }
  const planned = new Set(plan.tasks.map(task => task.job?.id).filter(Boolean))
  const left = new Map((plan.notRun ?? []).map(entry => [entry.job.id, entry]))
  const out = new Set((night.user?.out ?? []).map(job => job.id))
  for (const item of night.jobs) {
    if (planned.has(item.id) || out.has(item.id)) continue
    if (item.mode === 'picked') {
      problems.push(`你选的「${item.name}」（${item.id}）计划里还没有它`)
      continue
    }
    const entry = left.get(item.id)
    if (!entry) problems.push(`夜航名单上的「${item.name}」（${item.id}）既没有任务，也没写在 notRun 里`)
    else if (item.mode === 'always') problems.push(`「${item.name}」每晚必跑，不能放进 notRun`)
  }
  for (const job of night.user?.out ?? []) if (planned.has(job.id)) problems.push(`你去掉了「${job.name}」，计划里还有它`)
  for (const job of night.user?.in ?? []) if (!planned.has(job.id)) problems.push(`你要加上「${job.name}」，计划里还没有它`)
  for (const entry of night.user?.scope ?? []) {
    const task = plan.tasks.find(item => item.job?.id === entry.id)
    if (task && !out.has(entry.id) && !sameScope(task.scope, entry.scope)) problems.push(`你让「${entry.name}」测：${scopeText(entry.scope)}，计划里测的是：${scopeText(task.scope)}`)
  }
  return problems
}

/** The team's settings, from nightly-shared.json, the page or the wiki. */
function parseShared(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('invalid-request', '设置要是一个 JSON 对象')
  if (input.prCommand !== undefined && typeof input.prCommand !== 'string') throw fail('invalid-request', 'prCommand 要是字符串')
  if (String(input.prCommand ?? '').length > MAX_COMMAND) throw fail('invalid-request', `prCommand 最长 ${MAX_COMMAND} 个字符`)
  if (has(input, 'prTimeoutSeconds') && !Number.isFinite(Number(input.prTimeoutSeconds))) throw fail('invalid-request', 'prTimeoutSeconds 要是秒数')
  if (input.machines !== undefined && !Array.isArray(input.machines)) throw fail('invalid-request', 'machines 要是数组，如 ["190", "192"]')
  if (input.jobs !== undefined && (!Array.isArray(input.jobs) || input.jobs.length > MAX_JOBS)) throw fail('invalid-request', `jobs 要是最多 ${MAX_JOBS} 项的数组`)
  const seen = new Set()
  const jobs = (input.jobs ?? []).flatMap((item, index) => {
    const id = clean(item?.id, 60)
    if (!id) throw fail('invalid-request', `jobs[${index}].id 不能为空`)
    if (seen.has(id)) return []
    seen.add(id)
    const mode = clean(item?.mode, 20) || 'changed'
    if (!MODES[mode]) throw fail('invalid-request', `jobs[${index}].mode 只能是 always（每晚必跑）或 changed（有改动才跑）`)
    if (item?.inputs !== undefined && (typeof item.inputs !== 'object' || item.inputs === null || Array.isArray(item.inputs))) throw fail('invalid-request', `jobs[${index}].inputs 是 { 输入名称: 值 }`)
    const inputs = Object.fromEntries(Object.entries(item?.inputs ?? {}).map(([name, value]) => [clean(name, 40), clean(value, 300)]).filter(([name, value]) => name && value))
    return [{ id, name: clean(item?.name, 200), mode, inputs }]
  })
  const timeout = Number(input.prTimeoutSeconds)
  return {
    runner: clean(input.runner, 200),
    prepareAt: parseTime(input.prepareAt, 'prepareAt'),
    startAt: parseTime(input.startAt, 'startAt'),
    machineFeature: clean(input.machineFeature, 40) || DEFAULTS.machineFeature,
    machines: [...new Set((input.machines ?? []).map(name => clean(name, 60)).filter(Boolean))].slice(0, MAX_MACHINES),
    prCommand: clean(input.prCommand, MAX_COMMAND),
    prTimeoutSeconds: Number.isFinite(timeout) && has(input, 'prTimeoutSeconds') ? Math.min(Math.max(Math.round(timeout), 5), 600) : DEFAULT_TIMEOUT,
    jobs,
  }
}

/** The team's settings as their wiki page: drawn from the settings alone, so it reads the same each time. */
export function nightlyPage(shared) {
  const inputs = item => Object.entries(item.inputs).map(([name, value]) => `${name} = ${value}`).join('；')
  return {
    id: NIGHTLY_PAGE,
    title: '夜航',
    description: shared.runner ? `由 ${shared.runner} 执行，名单上 ${shared.jobs.length} 个作业` : '还没指定执行机',
    body: [
      PAGE_HINT,
      '',
      '## 概要',
      '',
      `- 执行机：${shared.runner || '（还没指定）'}`,
      `- 时间（执行机的本地时间）：${shared.prepareAt ? `${shared.prepareAt} 生成今晚的计划` : '不自动生成'}，${shared.startAt ? `${shared.startAt} 开跑` : '不自动开跑'}`,
      `- 默认机器（${shared.machineFeature}）：${shared.machines.join('、') || '（没有）'}`,
      `- PR 查询命令：${shared.prCommand ? `\`${shared.prCommand.split('\n')[0]}\`` : '（没有）'}`,
      '',
      '## 名单',
      '',
      ...(shared.jobs.length
        ? ['| 作业 | 什么时候跑 | 固定的输入 |', '|---|---|---|', ...shared.jobs.map(item => `| ${item.name || item.id}（${item.id}） | ${MODES[item.mode]} | ${inputs(item)} |`)]
        : ['（空）']),
      '',
      '## PR 查询命令要输出什么',
      '',
      PR_CONTRACT,
      '',
      DATA_HEADING,
      '',
      composeScript('', 'data.json', `${JSON.stringify(shared, null, 2)}\n`),
    ].join('\n'),
  }
}

function parseNightlyPage(page) {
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

/** The PRs the command printed, newest merge first; the last line that parses wins, so a script may log before it. */
export function parsePrs(stdout) {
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
  const named = value => (value && typeof value === 'object' ? value.login ?? value.name ?? value.nameWithOwner ?? value.oid ?? value.path ?? '' : value)
  return list.slice(0, MAX_PRS).flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const files = Array.isArray(item.files) ? item.files.map(file => clean(named(file), 300)).filter(Boolean) : []
    const merged = Date.parse(String(item.mergedAt ?? ''))
    return [{
      number: Number.isFinite(Number(item.number)) ? Number(item.number) : clean(item.number, 40),
      title: clean(item.title, 300),
      author: clean(named(item.author), 80),
      mergedAt: Number.isFinite(merged) ? merged : null,
      base: clean(item.baseRefName ?? named(item.base), 120),
      url: clean(item.url, 400),
      commit: clean(named(item.mergeCommit ?? item.commit), 80),
      repo: clean(named(item.repo ?? item.repository), 160),
      files: files.slice(0, MAX_FILES),
      fileCount: files.length,
    }]
  }).sort((a, b) => (b.mergedAt ?? 0) - (a.mergedAt ?? 0))
}

function run(command, timeoutMs) {
  return new Promise(resolve => {
    exec(command, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr: String(stderr ?? '').trim() })
    })
  })
}

const prLine = pr => {
  const files = pr.files.length ? `：${pr.files.slice(0, 12).join('、')}${pr.fileCount > 12 ? ` 等 ${pr.fileCount} 个文件` : ''}` : ''
  const merged = [pr.author, pr.mergedAt ? `${stamp(pr.mergedAt)} 合入` : '合入', pr.base ? `${pr.base}` : ''].filter(Boolean).join(' ')
  return `- ${pr.repo ? `${pr.repo}` : ''}#${pr.number} ${pr.title}（${merged}${pr.commit ? `，${pr.commit.slice(0, 7)}` : ''}）${files}`
}

/** What the Router of a night made by hand is told: the jobs picked, the machines, what each tests, when it runs. */
function pickedBrief({ night, list, given }) {
  const machine = night.machineFeature
  const scopes = new Map(night.user.scope.map(item => [item.id, item.scope]))
  const jobLine = ({ job, inputs, last }) => {
    const conditions = job.conditions.map(entry => `${entry.name} = ${entry.value}`).join('，') || '无条件'
    const tested = last ? `上次测过：${stamp(last.endedAt)}${last.revision?.commit ? `，代码 ${last.revision.branch ? `${last.revision.branch}@` : ''}${last.revision.commit.slice(0, 7)}` : ''}` : '还没测过'
    const asked = inputs.map(entry => (entry.name === machine
      ? `${entry.name}（从可用的机器里选，条件 ${entry.condition}）`
      : given[job.id]?.[entry.name] ? `${entry.name} = ${given[job.id][entry.name]}（用户填的）` : `${entry.name}（条件 ${entry.condition}；填法：${entry.input}；用户没填，按作业文档和上一次的填）`))
    const scope = scopes.get(job.id)
    return `- ${job.name}（${job.id}）· ${conditions} · ${tested}${asked.length ? ` · 每次要填：${asked.join('；')}` : ''} · ${scope ? `这次只测（用户选的）：${scopeText(scope)}，任务的 scope 写 ${JSON.stringify(scopeInput(scope))}` : '测哪些由你定'}`
  }
  return [
    `【夜班】夜航：用户在作业表选了 ${list.length} 个作业，创建了一次夜航，请出计划。${night.startAt ? `${hhmm(night.startAt)} 到点后框架会通知你开始` : '用户确认后框架会马上通知你开始'}。`,
    '',
    '## 可用的机器',
    `${night.machines.join('、')}。任务的「${machine}」输入只能从这里选（多台用 + 连接），台数和作业的条件一致，超出的会被拒绝；不用问用户。`,
    '',
    '## 用户选的作业',
    ...list.map(jobLine),
    '',
    '## 怎么做',
    '1. 用 nightshift_job_read 读这些作业。',
    '2. 用 nightshift_plan 出计划：每个作业一项任务，都要跑，不用判断影响，也不写 notRun；why 写「用户选的」，有别的考虑也可以写上。inputs 照上面填。用户选了测哪些的，scope 照写；没选的，测哪些由你按作业文档和知识库定（不写 scope 就是全部）。共用一台机器的任务，执行时由你排先后；机器不够的，在对话里说明，用户会在夜航页面调整。',
    '3. 计划由用户在夜航页面确认，确认前不要开始执行。用户在页面上调整好（去掉、加上作业，改测哪些，改机器）会一次交给你，照着用 nightshift_plan_edit 一次改完。',
  ].join('\n')
}

/** What the 夜航 Router is told when its Session opens. */
function nightBrief({ night, by, list, prs }) {
  const machine = night.machineFeature
  const jobLine = ({ item, job, inputs, last }) => {
    const conditions = job.conditions.map(entry => `${entry.name} = ${entry.value}`).join('，') || '无条件'
    const tested = last
      ? `上次测过：${stamp(last.endedAt)}${last.revision?.commit ? `，代码 ${last.revision.branch ? `${last.revision.branch}@` : ''}${last.revision.commit.slice(0, 7)}${last.revision.committedAt ? `（提交于 ${stamp(last.revision.committedAt)}）` : ''}` : ''}`
      : '还没测过'
    const asked = inputs.map(entry => (entry.name === machine
      ? `${entry.name}（从今晚的机器里选，条件 ${entry.condition}）`
      : item.inputs[entry.name] ? `${entry.name} = ${item.inputs[entry.name]}（名单里定好的）` : `${entry.name}（条件 ${entry.condition}；填法：${entry.input}；名单里没定，按作业文档和上一次的填）`))
    return `- ${job.name}（${job.id}）· ${conditions} · ${MODES[item.mode]} · ${tested}${asked.length ? ` · 每次要填：${asked.join('；')}` : ''}`
  }
  const prPart = prs.error
    ? [`这次拿不到 PR：${prs.error}。当作名单上的作业都可能受影响，全部跑，why 写「PR 查询失败，全部跑」。`]
    : prs.list.length === 0
      ? [`查询起点 ${new Date(prs.since).toISOString()} 以来没有合入的 PR。`]
      : [`查询起点 ${new Date(prs.since).toISOString()}，共 ${prs.list.length} 个，新的在前：`, ...prs.list.map(prLine)]
  return [
    `【夜班】夜航：请为今晚（${dayLabel(night.date)}）出计划。${by === 'auto' ? '这个会话是框架按夜航设置的时间开的' : '用户在夜航页面点了「现在生成」'}；${night.startAt ? `${hhmm(night.startAt)} 到点后框架会通知你开始` : '没有设开跑时间，用户在页面上点「现在开始」时框架会通知你'}。`,
    '',
    '## 今晚可用的机器',
    `${night.machines.join('、')}。任务的「${machine}」输入只能从这里选（多台用 + 连接），台数和作业的条件一致，超出的会被拒绝；不用问用户。`,
    '',
    '## 夜航名单',
    ...list.map(jobLine),
    '',
    '## 上次测过以后合入的 PR',
    ...prPart,
    '',
    '## 怎么做',
    '1. 用 nightshift_job_read 读名单上的作业：作业文档里写着它测什么、受哪些代码影响。',
    '2. 「每晚必跑」的都跑。「有改动才跑」的，看它上次测过以后合入的 PR（合入晚于它上次测的代码）：合入的是它测的分支，改的是它测的服务或依赖，就跑；没有相关的 PR 就不跑；拿不准的跑；还没测过的跑。',
    '3. 用 nightshift_plan 出计划：每个要跑的作业一项任务，why 写为什么跑（如「#231 改了 orders/query.js」「每晚必跑」），inputs 照上面填；名单上不跑的写进 notRun，reason 写为什么不跑（如「12-04 测过以后没有合入 main 的 PR」）。共用一台机器的任务，执行时由你排先后。机器不够今晚都跑的，在对话里说明，用户会在夜航页面调整。',
    '4. 计划由用户在夜航页面确认，确认前不要开始执行。用户在页面上调整好（去掉、加上作业，改机器）会一次交给你，照着用 nightshift_plan_edit 一次改完。',
  ].join('\n')
}

export function createNightly({ dir, knowledgeDir = '', ledger, me, logger }) {
  const file = path.join(dir, 'nightly.json')
  const sharedFile = path.join(dir, 'nightly-shared.json')
  const self = me ? `${me.user}@${me.host}` : ''
  /** `draft`: the night being made by hand, not given to a Router yet, or null: { id, at, machines[], startAt (HH:MM or ''), jobs[{ id, inputs, scope }] }. */
  let local = { approved: null, nights: [], draft: null }
  /** The team's settings, or null when there are none yet. */
  let shared = null
  let service = null
  /** A night being prepared (the PR query, the Session), so a tick and a click don't make two. */
  let preparing = null
  let timer = null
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

  async function load() {
    try {
      const raw = await readRaw(file)
      // Older files kept a list of drafts; the latest is the one.
      const draft = raw?.draft ?? (Array.isArray(raw?.drafts) ? raw.drafts.at(-1) : null) ?? null
      local = { approved: typeof raw?.approved === 'string' ? raw.approved : null, nights: Array.isArray(raw?.nights) ? raw.nights : [], draft }
    } catch (cause) {
      logger?.warn?.(`dsh-nightshift: nightly.json 读取失败，按空处理：${cause?.message ?? cause}`)
    }
    try {
      const raw = await readRaw(sharedFile)
      shared = raw ? parseShared(raw) : null
    } catch (cause) {
      logger?.warn?.(`dsh-nightshift: nightly-shared.json 读取失败，按没有夜航设置处理：${cause?.message ?? cause}`)
      shared = null
    }
  }

  const saveLocal = () => writeAtomic(file, `${JSON.stringify({ approved: local.approved, nights: local.nights.slice(-MAX_NIGHTS), draft: local.draft }, null, 2)}\n`)

  async function writeShared(next) {
    if (next) await writeAtomic(sharedFile, `${JSON.stringify(next, null, 2)}\n`)
    else await rm(sharedFile, { force: true })
    shared = next
  }

  const settings = () => shared ?? DEFAULTS
  const isRunner = () => Boolean(self && shared?.runner === self)
  /** The PR command and whether this machine may run it: the team's, once agreed to here. */
  const prCommand = () => ({ command: settings().prCommand, runnable: Boolean(settings().prCommand) && local.approved === settings().prCommand })

  /** A job's latest execution that recorded the code it ran, else its latest. */
  function lastTested(jobId) {
    const runs = ledger.executions(jobId)
    const row = runs.find(item => item.revision?.commit) ?? runs[0] ?? null
    return row ? { endedAt: row.endedAt, revision: row.revision ?? null, status: row.status } : null
  }

  /** The PRs merged since the earliest of the listed jobs was last tested. */
  async function queryPrs(list, now, command = prCommand()) {
    const starts = list.map(({ last }) => last?.revision?.committedAt ?? last?.endedAt ?? now - FIRST_LOOKBACK_MS)
    const since = Math.max(Math.min(...starts, now), now - MAX_LOOKBACK_MS)
    if (!command.command) return { since, list: [], error: '夜航设置里还没有 PR 查询命令', command: '' }
    if (!command.runnable) return { since, list: [], error: 'PR 查询命令是从 wiki 来的，执行机上还没确认运行', command: command.command }
    const iso = new Date(since).toISOString().replace(/\.\d{3}Z$/, 'Z')
    const timeoutSeconds = settings().prTimeoutSeconds
    const { error, stdout, stderr } = await run(command.command.replaceAll('{since}', iso).replaceAll('{knowledge}', knowledgeDir.split(path.sep).join('/')), timeoutSeconds * 1000)
    if (error) return { since, list: [], error: error.killed ? `超过 ${timeoutSeconds} 秒没有返回` : `退出码 ${error.code ?? '?'}${stderr ? `：${stderr.slice(0, 300)}` : ''}`, command: command.command }
    try {
      return { since, list: parsePrs(stdout).filter(pr => pr.mergedAt === null || pr.mergedAt >= since), error: '', command: command.command }
    } catch (cause) {
      return { since, list: [], error: `${cause.message}${stderr ? `；标准错误：${stderr.slice(0, 200)}` : ''}`, command: command.command }
    }
  }

  /** The listed jobs as they are now; deleted or unknown ones drop out. */
  function listed() {
    return settings().jobs.flatMap(item => {
      const job = ledger.job(item.id)
      if (!job || job.deletedAt) return []
      return [{ item, job, inputs: ledger.jobInputs(job), last: lastTested(job.id) }]
    })
  }

  const manual = night => night.kind === 'manual'

  /** The night shown as 今晚: the latest scheduled one prepared here that is still today's, still running, or not long past its start; none once given up. */
  function current(now = Date.now()) {
    const night = local.nights.findLast(item => !item.replaced && !manual(item))
    if (!night || night.dropped) return null
    if (night.date === localDate(now)) return night
    if (service?.nightView(night.sessionId)?.stage === 'running') return night
    return now < (night.startAt ?? night.at) + NIGHT_SPAN_MS ? night : null
  }

  /** What a job's latest execution that had inputs was given, but the machine: a draft's defaults. */
  function lastInputs(job) {
    const feature = settings().machineFeature
    const given = ledger.executions(job.id).find(row => Object.keys(row.inputs ?? {}).length)?.inputs ?? {}
    return Object.fromEntries(ledger.jobInputs(job).filter(item => item.name !== feature && given[item.name]).map(item => [item.name, given[item.name]]))
  }

  /**
   * A draft as the page sends it, checked: jobs that exist (a job new to it
   * gets the inputs its last execution had), each scope against its job, the
   * machines, the time. A job's inputs and scope are what the user set.
   */
  function parseDraft(input, before) {
    // A part not given keeps the draft's.
    const given = Array.isArray(input?.jobs) ? input.jobs : before?.jobs ?? []
    const ids = [...new Set(given.map(item => clean(item?.id ?? item, 60)).filter(Boolean))].slice(0, MAX_JOBS)
    const feature = settings().machineFeature
    const jobs = ids.flatMap(id => {
      const job = ledger.job(id)
      if (!job || job.deletedAt) return []
      const entry = given.find(item => (item?.id ?? item) === id)
      const kept = before?.jobs.find(item => item.id === id)
      const asked = ledger.jobInputs(job).filter(item => item.name !== feature).map(item => item.name)
      const raw = entry?.inputs ?? kept?.inputs ?? lastInputs(job)
      const inputs = Object.fromEntries(asked.map(name => [name, clean(raw?.[name], 300)]).filter(([, value]) => value))
      return [{ id, inputs, scope: parseScope(entry && typeof entry === 'object' && 'scope' in entry ? entry.scope : kept?.scope ?? null, job, `「${job.name}」的范围`) }]
    })
    return {
      id: before?.id ?? `draft-${randomUUID().slice(0, 8)}`,
      at: before?.at ?? Date.now(),
      machines: [...new Set((Array.isArray(input?.machines) ? input.machines : before?.machines ?? settings().machines).map(name => clean(name, 60)).filter(Boolean))].slice(0, MAX_MACHINES),
      startAt: input?.startAt !== undefined ? parseTime(input.startAt, 'startAt') : before?.startAt ?? '',
      jobs,
    }
  }

  function draftOf(id) {
    if (!local.draft || local.draft.id !== id) throw fail('invalid-state', '这份草稿已经不在了，可能已经交给 Router 或者放弃了')
    return local.draft
  }

  /** Nights made by hand still shown as cards: not run yet, running, or ended within the last few hours. */
  function activeManual(now = Date.now()) {
    return local.nights.filter(item => {
      if (!manual(item) || item.replaced || item.dropped) return false
      const state = service?.nightView(item.sessionId)
      if (!state) return false
      return state.stage !== 'done' || now - (state.run?.endedAt ?? item.at) < MANUAL_SHOWN_MS
    })
  }

  /** The night not done yet here, tonight's or one made by hand, or null; there is at most one. */
  function liveNight(now = Date.now()) {
    const going = night => !['done', 'gone'].includes(service?.nightView(night.sessionId)?.stage ?? 'gone')
    return [current(now), ...activeManual(now)].find(night => night && going(night)) ?? null
  }

  const nightLabel = night => (manual(night) ? `${hhmm(night.at)} 创建的手动夜航` : '今晚的夜航')

  /** What is under way here, the one thing a new night would be a second of: 'draft', 'manual', 'tonight' or null. */
  function underWay(now = Date.now()) {
    if (local.draft) return 'draft'
    const night = liveNight(now)
    return night ? (manual(night) ? 'manual' : 'tonight') : null
  }

  /**
   * A night made by hand (创建夜航): the jobs picked, the machines, what the
   * user filled in for their other inputs (`inputs`, `{ jobId: { name: value } }`),
   * what each tests (`scopes`, `{ jobId: scope }`) and when it runs (`startAt`,
   * HH:MM, the next one; none: once confirmed). Anyone may make one; it runs here.
   */
  async function create({ jobs: refs, machines, startAt, inputs = {}, scopes = {} }, now = Date.now()) {
    if (!service) throw fail('unavailable', '夜班还没准备好')
    const going = liveNight(now)
    if (going) throw fail('invalid-state', `${nightLabel(going)}还没结束，同时只能有一次夜航：等它跑完，或者放弃它`)
    const ids = [...new Set((Array.isArray(refs) ? refs : []).map(id => clean(id, 60)).filter(Boolean))]
    if (ids.length === 0) throw fail('invalid-request', '至少选一个作业')
    if (ids.length > MAX_JOBS) throw fail('invalid-request', `一次最多 ${MAX_JOBS} 个作业`)
    const list = ids.map(id => {
      const job = ledger.job(id)
      if (!job || job.deletedAt) throw fail('unknown-job', `没有作业 ${id}`)
      return { job, inputs: ledger.jobInputs(job), last: lastTested(job.id) }
    })
    const pool = [...new Set((Array.isArray(machines) ? machines : []).map(name => clean(name, 60)).filter(Boolean))].slice(0, MAX_MACHINES)
    if (pool.length === 0) throw fail('invalid-request', '先选可用的机器')
    const time = parseTime(startAt, 'startAt')
    const feature = settings().machineFeature
    const given = Object.fromEntries(list.map(({ job, inputs: asked }) => [job.id, Object.fromEntries(asked
      .filter(item => item.name !== feature)
      .map(item => [item.name, clean(inputs?.[job.id]?.[item.name], 300)])
      .filter(([, value]) => value))]))
    const picked = list.flatMap(({ job }) => {
      const scope = parseScope(scopes?.[job.id] ?? null, job, `「${job.name}」的范围`)
      return scope ? [{ id: job.id, name: job.name, scope }] : []
    })
    const date = localDate(now)
    const night = {
      kind: 'manual',
      date,
      machines: pool,
      machineFeature: feature,
      jobs: list.map(({ job }) => ({ id: job.id, name: job.name, mode: 'picked' })),
      startAt: time ? nextAt(now, time) : null,
      user: { out: [], in: [], scope: picked },
      adjust: { drop: [], add: [], scope: [], machines: null },
      update: null,
    }
    const sessionId = await service.openNight({ title: `夜航 · 手动 · ${stamp(now)}`, night, brief: pickedBrief({ night, list, given }) })
    await exclusive(async () => {
      await load()
      local.nights.push({ kind: 'manual', date, sessionId, at: now, by: 'page', startAt: night.startAt, startedAt: null, prs: null })
      await saveLocal()
    })
    logger?.info?.(`dsh-nightshift: 手动夜航已创建（${list.length} 个作业），会话 ${sessionId}`)
    return sessionId
  }

  /** Open tonight's 夜航 Session: query the PRs, hand the Router the list, the PRs and the machines. */
  function prepare({ machines, by = 'page', now = Date.now() } = {}) {
    if (preparing) throw fail('invalid-state', '正在生成今晚的计划')
    if (!isRunner()) throw fail('invalid-state', settings().runner ? `夜航由 ${settings().runner} 执行，在那台电脑上生成` : '先在夜航设置里指定执行机')
    if (!service) throw fail('unavailable', '夜班还没准备好')
    const list = listed()
    if (list.length === 0) throw fail('invalid-state', '夜航名单是空的：先在设置里选要夜航的作业')
    const pool = [...new Set((machines ?? settings().machines).map(name => clean(name, 60)).filter(Boolean))]
    if (pool.length === 0) throw fail('invalid-request', '先选今晚可用的机器')
    const before = current(now)
    if (before && service.nightView(before.sessionId)?.stage === 'running') throw fail('invalid-state', '今晚的夜航正在执行，不能重新生成')
    // Only tonight's may be made again; anything else under way is a second night.
    const busy = underWay(now)
    if (busy === 'draft') throw fail('invalid-state', '有一份手动夜航的草稿：同时只能有一次夜航，先把它交给 Router 跑完，或者放弃它')
    if (busy === 'manual') throw fail('invalid-state', `${nightLabel(liveNight(now))}还没结束：同时只能有一次夜航，等它跑完，或者放弃它`)
    preparing = (async () => {
      const prs = await queryPrs(list, now)
      const date = localDate(now)
      const night = {
        date,
        machines: pool,
        machineFeature: settings().machineFeature,
        jobs: list.map(({ item, job }) => ({ id: job.id, name: job.name, mode: item.mode })),
        startAt: settings().startAt ? nextAt(now, settings().startAt) : null,
        user: { out: [], in: [], scope: [] },
        adjust: { drop: [], add: [], scope: [], machines: null },
        update: null,
      }
      const sessionId = await service.openNight({
        title: `夜航 · ${date.slice(5)}`,
        night,
        brief: nightBrief({ night, by, list, prs }),
      })
      await exclusive(async () => {
        await load()
        for (const item of local.nights) if (item.date === date && !item.replaced && !manual(item)) item.replaced = true
        local.nights.push({ date, sessionId, at: now, by, startAt: night.startAt, startedAt: null, prs })
        await saveLocal()
      })
      logger?.info?.(`dsh-nightshift: 夜航 ${date} 已生成（${by === 'auto' ? '定时' : '页面'}），会话 ${sessionId}`)
      return sessionId
    })().finally(() => { preparing = null })
    return preparing
  }

  /** Tell the Router of a confirmed night to begin, and note it. */
  async function begin(night, reason) {
    await service.startNight(night.sessionId, reason)
    await exclusive(async () => {
      await load()
      const stored = local.nights.find(item => item.sessionId === night.sessionId)
      if (stored) stored.startedAt = Date.now()
      await saveLocal()
    })
  }

  /** Start a confirmed night with nothing pending once its `startAt` comes, within the window. */
  async function startDue(night, now) {
    if (!night?.startAt || night.startedAt || now < night.startAt || now >= night.startAt + START_WINDOW_MS) return
    const view = service.nightView(night.sessionId)
    if (view?.stage !== 'ready' || view.problems.length > 0 || view.pending || view.updating) return
    await begin(night, `夜航到点了（${hhmm(night.startAt)}）`).catch(cause => logger?.warn?.(`dsh-nightshift: 夜航开跑失败：${cause?.message ?? cause}`))
  }

  /**
   * The clock: on any machine, start the nights made by hand here when their
   * time comes; on the runner, also prepare tonight at `prepareAt` and start it at its `startAt`.
   */
  async function tick(now = Date.now()) {
    if (!service) return
    await load()
    for (const night of activeManual(now)) await startDue(night, now)
    if (preparing || !isRunner()) return
    const { prepareAt, startAt } = settings()
    const today = localDate(now)
    // A night made by hand under way (or its draft) holds tonight's back; the page says so.
    const held = ['draft', 'manual'].includes(underWay(now))
    if (prepareAt && !held && !local.nights.some(item => item.date === today && !manual(item))) {
      const at = atTime(today, prepareAt)
      const until = startAt ? nextAt(at, startAt) : at + NIGHT_SPAN_MS
      if (now >= at && now < until) {
        await prepare({ by: 'auto', now }).catch(cause => logger?.warn?.(`dsh-nightshift: 夜航自动生成失败：${cause?.message ?? cause}`))
        return
      }
    }
    await startDue(current(now), now)
  }

  /** A night with what its Session holds now; `late` once its start time passed with nothing started. */
  function nightOf(night, now = Date.now()) {
    const view = service?.nightView(night.sessionId) ?? null
    const waiting = view && (view.stage === 'review' || view.stage === 'ready' || view.stage === 'discuss') && !night.startedAt
    return {
      ...night,
      ...(view ?? { stage: 'gone' }),
      late: Boolean(waiting && night.startAt && now >= night.startAt),
      missed: Boolean(waiting && night.startAt && now >= night.startAt + START_WINDOW_MS),
    }
  }


  function view(now = Date.now()) {
    const tonight = current(now)
    const handMade = activeManual(now)
    const command = prCommand()
    const { prepareAt, startAt } = settings()
    const today = localDate(now)
    const prepared = local.nights.some(item => item.date === today && !manual(item))
    return {
      me: self,
      runner: settings().runner,
      isRunner: isRunner(),
      configured: Boolean(shared),
      shared: settings(),
      // The team's PR command waiting for this machine's go-ahead (only the runner runs it).
      approval: isRunner() && command.command && !command.runnable ? { command: command.command, first: !local.approved } : null,
      contract: PR_CONTRACT,
      page: NIGHTLY_PAGE,
      modes: MODES,
      features: ledger.features().map(feature => ({ name: feature.name, input: feature.input })),
      jobs: ledger.jobs().map(job => ({ id: job.id, name: job.name, service: job.service, conditions: job.conditions, goals: job.goals, inputs: ledger.jobInputs(job), last: lastTested(job.id) })),
      next: {
        prepareAt: prepareAt && !prepared ? (now < atTime(today, prepareAt) ? atTime(today, prepareAt) : null) : null,
        startAt: startAt ? nextAt(now, startAt) : null,
      },
      preparing: Boolean(preparing),
      tonight: tonight ? nightOf(tonight, now) : null,
      // Nights made by hand and not long done, newest first.
      manual: handMade.map(item => nightOf(item, now)).reverse(),
      nights: local.nights.filter(item => !item.replaced && item !== tonight && !handMade.includes(item)).slice(-14).reverse().map(item => nightOf(item, now)),
      // The night being made by hand, with the jobs still there.
      draft: local.draft ? { ...local.draft, jobs: local.draft.jobs.filter(item => ledger.job(item.id) && !ledger.job(item.id).deletedAt) } : null,
      underWay: underWay(now),
    }
  }

  /** A write from the sync goes ahead only if the settings are still what the sync read (`expected`, a page hash or null). */
  const unchanged = expected => expected === undefined || (shared ? contentHash(nightlyPage(shared)) : null) === expected

  /** The team's settings as a collection for the knowledge sync: the one page `NIGHTLY_PAGE`. */
  const collection = {
    owns: id => id === NIGHTLY_PAGE,
    appendOnly: false,
    exclusive,
    changed: () => {},
    async items() {
      await load()
      return shared ? [nightlyPage(shared)] : []
    },
    async take(_id, page, _note, expected) {
      const next = parseNightlyPage(page)
      await load()
      if (!unchanged(expected)) return null
      await writeShared(next)
      return nightlyPage(next)
    },
    async drop(_id, _note, expected) {
      await load()
      if (!unchanged(expected)) return null
      await writeShared(null)
      return true
    },
  }

  /** The night an action from the page is on: the one with `sessionId`, else tonight's. */
  function tonight(sessionId = null) {
    if (sessionId) {
      const night = local.nights.find(item => item.sessionId === sessionId && !item.replaced)
      if (!night) throw fail('invalid-state', '没有这一次夜航，可能已经重新生成了')
      return night
    }
    const night = current()
    if (!night) throw fail('invalid-state', '今晚还没有生成计划')
    return night
  }

  return {
    load,
    collection,
    /** The service the nights go through: it owns the Sessions and their plans. */
    connect(next) {
      service = next
    },
    /** Start the clock; returns its stop. */
    schedule() {
      timer = setInterval(() => void tick().catch(cause => logger?.warn?.(`dsh-nightshift: 夜航定时检查失败：${cause?.message ?? cause}`)), TICK_MS)
      timer.unref?.()
      const first = setTimeout(() => void tick().catch(() => {}), 5_000)
      first.unref?.()
      return () => {
        clearInterval(timer)
        clearTimeout(first)
      }
    },
    tick,
    async read() {
      await load()
      return view()
    },
    /** Set the team's settings from the page; the PR command set here is agreed to here. The next sync takes them to the wiki. */
    setShared(input) {
      const next = parseShared(input)
      // Names ride along for the wiki page's list; the ids are what count.
      next.jobs = next.jobs.map(item => ({ ...item, name: ledger.job(item.id)?.name ?? item.name }))
      return exclusive(async () => {
        await load()
        await writeShared(next)
        local.approved = next.prCommand || local.approved
        await saveLocal()
        return view()
      })
    },
    /** Agree to run the team's PR command on this machine: the one the page showed, so a newer one is asked about again. */
    approve(command) {
      return exclusive(async () => {
        await load()
        if (!shared?.prCommand || shared.prCommand !== command) throw fail('invalid-state', '团队的 PR 查询命令又改了，请重新看一下再确认')
        local.approved = command
        await saveLocal()
        return view()
      })
    },
    /** Run a PR command from the settings form, not saved yet, over the last week; nothing is kept. */
    async tryPrs(command) {
      const text = clean(command, MAX_COMMAND)
      if (!text) throw fail('invalid-request', '先写 PR 查询命令')
      const now = Date.now()
      const result = await queryPrs([{ last: { endedAt: now - 7 * 86_400_000 } }], now, { command: text, runnable: true })
      return { since: result.since, error: result.error, count: result.list.length, prs: result.list.slice(0, 8) }
    },
    async prepare(machines) {
      await load()
      await prepare({ machines, by: 'page' })
      return view()
    },
    /**
     * 创建夜航 with the jobs picked on the job table (or 新建夜航, none): there
     * is only ever one night here, so the jobs go to the one under way, the
     * draft or a night not started (noted as 加上, for the Router with the
     * other changes); with none, a draft is made. The reply carries the draft's
     * id as `created`, or the night's Session as `added`.
     */
    async draftNew(jobs = []) {
      await load()
      const ids = [...new Set((Array.isArray(jobs) ? jobs : []).map(id => clean(id, 60)).filter(Boolean))]
      const night = local.draft ? null : liveNight()
      if (night) {
        const state = service.nightView(night.sessionId)
        const label = nightLabel(night)
        if (state.stage === 'discuss') throw fail('invalid-state', `${label}还在等 Router 出计划，同时只能有一次夜航：出好以后再把作业加上去`)
        if (!['review', 'ready'].includes(state.stage) || night.startedAt) throw fail('invalid-state', `${label}正在执行，同时只能有一次夜航：跑完以后再建`)
        if (ids.length === 0) throw fail('invalid-state', `${label}还没结束，同时只能有一次夜航：要加作业就在它上面加`)
        const planned = new Set(state.plan.tasks.map(task => task.job?.id).filter(Boolean))
        for (const id of ids) if (!planned.has(id)) await service.adjustNight(night.sessionId, { job: id, change: 'add' })
        return { ...view(), added: night.sessionId }
      }
      return exclusive(async () => {
        await load()
        const before = local.draft
        const kept = before?.jobs ?? []
        const draft = parseDraft({ jobs: [...kept, ...ids.filter(id => !kept.some(item => item.id === id)).map(id => ({ id }))] }, before)
        local.draft = draft
        await saveLocal()
        return { ...view(), created: draft.id }
      })
    },
    /** Save a draft as the page edited it: `{ jobs[{ id, inputs?, scope? }], machines, startAt }`, each given part replacing the draft's. */
    draftSave(id, input) {
      return exclusive(async () => {
        await load()
        local.draft = parseDraft(input, draftOf(id))
        await saveLocal()
        return view()
      })
    },
    draftDrop(id) {
      return exclusive(async () => {
        await load()
        draftOf(id)
        local.draft = null
        await saveLocal()
        return view()
      })
    },
    /** 让 Router 出计划: the draft becomes a night made by hand, its Router given what the draft says. */
    async draftSubmit(id) {
      await load()
      const draft = draftOf(id)
      if (draft.jobs.length === 0) throw fail('invalid-request', '先加作业')
      const sessionId = await create({
        jobs: draft.jobs.map(item => item.id),
        machines: draft.machines,
        startAt: draft.startAt,
        inputs: Object.fromEntries(draft.jobs.map(item => [item.id, item.inputs])),
        scopes: Object.fromEntries(draft.jobs.filter(item => item.scope).map(item => [item.id, item.scope])),
      })
      await exclusive(async () => {
        await load()
        if (local.draft?.id === id) local.draft = null
        await saveLocal()
      })
      return { ...view(), created: sessionId }
    },
    /** 放弃 a night not started (tonight's, or the one `sessionId` names): its Router is told, and the night no longer counts as under way. */
    async abandon(sessionId = null) {
      await load()
      const night = tonight(sessionId)
      if (night.startedAt) throw fail('invalid-state', '这次夜航已经开始了：要停，在夜航会话里停')
      await service.dropNight(night.sessionId)
      await exclusive(async () => {
        await load()
        const stored = local.nights.find(item => item.sessionId === night.sessionId)
        if (stored) stored.dropped = Date.now()
        await saveLocal()
      })
      return view()
    },
    /**
     * Note a change to a night on the page (`{ job, change: drop | add | undo | scope }` or `{ machines }`);
     * nothing reaches the Router yet. The night is `sessionId`'s, else tonight's, as for the actions below.
     */
    async adjust(change, sessionId = null) {
      await load()
      await service.adjustNight(tonight(sessionId).sessionId, change)
      return view()
    },
    /** Hand the noted changes to the Router, all at once. */
    async submit(sessionId = null) {
      await load()
      await service.submitNight(tonight(sessionId).sessionId)
      return view()
    },
    /** Forget the noted changes. */
    async discard(sessionId = null) {
      await load()
      await service.adjustNight(tonight(sessionId).sessionId, { discard: true })
      return view()
    },
    async confirm(planId, version, sessionId = null) {
      await load()
      await service.confirm(tonight(sessionId).sessionId, planId, version)
      return view()
    },
    async start(sessionId = null) {
      await load()
      const night = tonight(sessionId)
      const state = service.nightView(night.sessionId)
      if (state?.stage !== 'ready') throw fail('invalid-state', state?.stage === 'review' ? '先确认计划' : '计划不在可以开始的状态')
      await begin(night, '用户在夜航页面点了「现在开始」')
      return view()
    },
  }
}
