import { composeScript, contentHash, splitScript } from './knowledge-store.js'
import { isMerged, jobLabel, whenText } from './ledger.js'
import { fail } from './model.js'
import { scopeText } from './scope.js'
import { isTableGoal, tableKeys } from './table-goal.js'

/**
 * The job table as wiki pages, so the team shares it: five collections for
 * `knowledge-sync.js`, beside the knowledge base.
 *
 * - `特性/<名称>`: a feature, plain Markdown anyone can edit: what it stands
 *   for, then a 「适用于」 section with the other features' values it is for
 *   (a line `- 形态：分布式` each; no section: every job), then a 「每次执行要填」
 *   section with how its input is filled (no section: none is asked).
 * - `目标/<名称>`: a team goal. Its 「怎么测」 section is how to test it and
 *   fill its result, edited as Markdown; its last code block is the rest of
 *   the definition as JSON (note, kind, keys, metrics, open, which jobs it
 *   applies to); what lies between is drawn from that block. A table's rows
 *   are each job's own, on its page.
 * - `作业/<id>`: a job. Its 「作业文档」 section is the job's document, edited
 *   as Markdown; its last code block is the rest of the definition as JSON
 *   (conditions, its rows of table goals, version, change log, and from
 *   before its old name and goals); what lies between is drawn from that block and only read by people.
 * - `不要的组合/<id>`: a combination the team doesn't want as a job: its
 *   conditions and why, drawn from the JSON in its last code block; deleting
 *   the page takes it back.
 * - `执行记录/<runId>`: an ended run with work filed under a job, written by
 *   the machine that ran it (`origin`): readable above, its ledger row and
 *   whole record as JSON in the last code block. Append-only: a run let go
 *   here (each job keeps its newest) leaves its page alone.
 *
 * A page is drawn from its item alone, so only a real change is one. Writes are
 * checked against the caller's page hash: each collection keeps the read
 * snapshots by that hash and serializes its operations, so one changed since
 * is refused rather than written over.
 */

export const FEATURES = '特性'
export const GOALS = '目标'
export const JOBS = '作业'
export const DECLINED = '不要的组合'
export const EXECUTIONS = '执行记录'

const INPUT_HEADING = '## 每次执行要填'
const WHEN_HEADING = '## 适用于'
const VALUE_WHEN_HEADING = '## 取值只用于'
const IN_GROUP_HEADING = '## 组内对比'
const BLANK_HEADING = '## 可以不写'
const ORDER_HEADING = '## 取值顺序'
const BLANK_LEAD = '没写就是：'
/** The section's text before it said what not written is. */
const OLD_BLANK_TEXT = '作业可以没有这个条件，没写就是没有（如没开这个特性）。'
/** The heading before it was 组内对比, still read off pages not written since. */
const OLD_IN_GROUP_HEADING = '## 相邻对比'
const IN_GROUP_TEXT = '别的条件都相同、只差这类条件的作业，在作业表里是一组，挨在一起对比，可以折叠。'
const DOC_HEADING = '## 作业文档'
const HOW_HEADING = '## 怎么测'
const DATA_HEADING = '## 定义（夜班读这一块）'
const RECORD_HEADING = '## 记录（夜班读这一块）'
const FEATURE_HINT = '> 夜班的特性，团队共用：作业条件里用这个名称的，都按这里的说明。写了「适用于」一节，只有这些作业有这个条件（每行一个特性和它的取值，如「- 形态：分布式」，几个取值用 、 分开），别的作业不能有；删掉这一节就是所有作业都可以有。写了「取值只用于」一节，每行一个取值只用于哪些作业（如「- xxx 特殊 只用于 服务：订单服务」，几个特性用 ； 分开），带这个取值的作业都要符合，那些作业照样可以用别的取值。写了「可以不写」一节（如「没写就是：关」），作业可以没有这个条件，没写就是那个值，作业表上空着；删掉这一节，只要有作业写了它，每个作业都要写。写了「取值顺序」一节（如「形态b、形态a」），作业表默认排序和补充作业按这个先后排，没写到的取值排在后面、按名称排；删掉这一节就都按名称排。写了「组内对比」一节，别的条件都相同、只差这类条件的作业在作业表里是一组（如 形态a、形态b），挨在一起，可以折叠；删掉这一节就不按它分组。写了「每次执行要填」一节，用这个条件的作业每次执行都要填它；删掉这一节就不用填。改这里就是改所有用它的作业，先和大家商量。'
const GOAL_HINT = '> 夜班的团队目标：同一份代码，每个适用的作业都要测它，结果按目标名称跨作业、跨轮对比。「怎么测」一节可以直接改；最下面的代码块是结构化的定义（说明、表格的 key 列和指标、劣化以谁为基准（degradation）、适用哪些作业；表格测哪些行是各作业自己的，在作业页上），改的时候要守 JSON 格式。改这里就是改所有适用的作业，先和大家商量。'
const JOB_HINT = '> 夜班的作业：条件就是作业（同样的条件只有一个作业），目标是团队共用的（见「目标」下的页面）。「作业文档」一节可以直接改，写这组条件下特有的东西；最下面的代码块是结构化的定义（条件，以及表格目标里这个作业测哪些行），夜班按它执行，改的时候要守 JSON 格式。其余部分照定义生成，在这里改不算数。'
const DECLINED_HINT = '> 夜班里团队不要的作业组合：作业表按特性的取值排列组合补充作业时，带着这些条件的组合不再建议。条件写全了是一个作业，少写几个就是一条规则（如 服务 = 商城前端、机器 = xxx 2机：前端不跑 2 机，哪个分支都一样）。最下面的代码块是定义，改的时候要守 JSON 格式；删掉这一页就是撤销。'
const EXECUTION_HINT = '> 夜班的一次执行记录，由跑它的电脑生成，请不要改。'
const MAX_RECORD = 300_000
const RUN_LABEL = { finished: '已完成', stopped: '已停止' }
const TASK_LABEL = { pending: '未下发', running: '执行中', review: '待验收', accepted: '已验收', skipped: '已跳过', cancelled: '已取消' }
const OUTCOME_LABEL = { done: '完成', blocked: '阻塞', failed: '失败' }
const GOAL_MARK = { pass: '✓', warn: '!', fail: '✗', untested: '–' }

/** A name as one wiki path segment: no spaces, dots or characters a file name can't have. */
const segment = name => String(name).trim().replace(/[\s.\\/:*?"<>|]+/g, '-')
const when = at => (at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '—')
const firstLine = value => String(value ?? '').trim().split('\n')[0].slice(0, 200)
const conditionsText = conditions => (conditions?.length ? conditions.map(item => `${item.name} = ${item.value}`).join('；') : '（无）')
const jsonBlock = (heading, data) => `${heading}\n\n${composeScript('', 'data.json', `${JSON.stringify(data, null, 2)}\n`)}`

/** The JSON in a page's last code block; what is wrong with it is the sync's error for the page. */
function readBlock(page, what) {
  const parts = splitScript(page.body)
  if (!parts?.code.trim()) throw fail('invalid-request', `页面最后没有${what}的代码块`)
  try {
    return JSON.parse(parts.code)
  } catch (cause) {
    throw fail('invalid-request', `${what}的代码块不是合法的 JSON：${cause.message}`)
  }
}

/** The lines of a body between the line `from` (exclusive) and the next `## ` heading, or `to`. */
function section(body, from, to = null) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n')
  const start = lines.findIndex(line => line.trim() === from)
  if (start === -1) return null
  let end = to ? lines.findLastIndex(line => line.trim() === to) : -1
  if (end <= start) end = to ? lines.length : lines.findIndex((line, index) => index > start && /^##\s/.test(line))
  if (end === -1) end = lines.length
  return lines.slice(start + 1, end).join('\n').trim()
}

// ------------------------------------------------------------ features

export function featurePage(feature) {
  return {
    id: `${FEATURES}/${segment(feature.name)}`,
    title: feature.name,
    description: firstLine(feature.note),
    body: [
      FEATURE_HINT,
      '',
      feature.note || '（还没有说明）',
      ...(feature.when?.length ? ['', WHEN_HEADING, '', ...feature.when.map(rule => `- ${rule.name}：${rule.values.join('、')}`)] : []),
      ...(feature.valueWhen?.length ? ['', VALUE_WHEN_HEADING, '', ...feature.valueWhen.map(item => `- ${item.value} 只用于 ${item.when.map(rule => `${rule.name}：${rule.values.join('、')}`).join('；')}`)] : []),
      ...(feature.blank ? ['', BLANK_HEADING, '', `${BLANK_LEAD}${feature.blank}`] : []),
      ...(feature.order?.length ? ['', ORDER_HEADING, '', feature.order.join('、')] : []),
      ...(feature.inGroup ? ['', IN_GROUP_HEADING, '', IN_GROUP_TEXT] : []),
      ...(feature.input ? ['', INPUT_HEADING, '', feature.input] : []),
      '',
    ].join('\n'),
  }
}

/** The 「适用于」 section's lines, `- 形态：分布式、混合` each. */
function parseWhenLines(text) {
  return String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const match = line.match(/^[-*]\s*(.+?)\s*[：:]\s*(.+)$/)
    if (!match) throw fail('invalid-request', `「适用于」一节每行写「- 特性：取值、取值」，这一行不是：${line}`)
    return { name: match[1], values: match[2].split(/[、，,]/).map(value => value.trim()).filter(Boolean) }
  })
}

/** The 「取值只用于」 section's lines, `- xxx 特殊 只用于 服务：订单服务；分支：main` each. */
function parseValueWhenLines(text) {
  return String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const match = line.match(/^[-*]\s*(.+?)\s+只用于\s+(.+)$/)
    if (!match) throw fail('invalid-request', `「取值只用于」一节每行写「- 取值 只用于 特性：取值、取值」，这一行不是：${line}`)
    return { value: match[1], when: parseWhenLines(match[2].split(/[；;]/).map(part => `- ${part.trim()}`).join('\n')) }
  })
}

/** What 「可以不写」 says not written is: `没写就是：关` gives 关; no section, none. */
function blankOf(text) {
  if (text === null) return ''
  const said = text.trim() === OLD_BLANK_TEXT ? '没有' : text.trim().replace(/^没写就是\s*[：:]?\s*/, '').trim()
  if (!said) throw fail('invalid-request', `「可以不写」一节写明没写时是什么，如「${BLANK_LEAD}关」`)
  return said
}

/** The 「取值顺序」 section's values, first to last: 形态b、形态a, or one per line. */
const orderOf = text => String(text ?? '').split(/\n|[、，,]/).map(value => value.trim().replace(/^[-*]\s*/, '').trim()).filter(Boolean)

function parseFeaturePage(page) {
  const lines = String(page.body ?? '').replace(/\r\n/g, '\n').split('\n')
  while (lines.length && (lines[0].startsWith('>') || !lines[0].trim())) lines.shift()
  const body = lines.join('\n')
  const at = lines.findIndex(line => [INPUT_HEADING, WHEN_HEADING, VALUE_WHEN_HEADING, BLANK_HEADING, ORDER_HEADING, IN_GROUP_HEADING, OLD_IN_GROUP_HEADING].includes(line.trim()))
  const note = (at === -1 ? body : lines.slice(0, at).join('\n')).trim()
  return { name: String(page.title ?? '').trim(), note: note === '（还没有说明）' ? '' : note, input: section(body, INPUT_HEADING) ?? '', when: parseWhenLines(section(body, WHEN_HEADING)), valueWhen: parseValueWhenLines(section(body, VALUE_WHEN_HEADING)), blank: blankOf(section(body, BLANK_HEADING)), order: orderOf(section(body, ORDER_HEADING)), inGroup: section(body, IN_GROUP_HEADING) !== null || section(body, OLD_IN_GROUP_HEADING) !== null }
}

// ---------------------------------------------------------------- goals

/** A goal's shape in one line: plain, or a table's key columns and metrics. */
function goalShape(goal) {
  if (!isTableGoal(goal)) return '普通目标：一个结果'
  const metrics = goal.metrics.map(metric => `${metric.name}${metric.unit ? ` ${metric.unit}` : ''}${metric.better ? `（越${metric.better === 'lower' ? '低' : '高'}越好）` : ''}`).join('、')
  return `表格目标：key 列 ${tableKeys(goal).map(column => column.name).join(' + ')}；指标 ${metrics}；行由各作业自己列${goal.open ? '（也接受没列的行）' : ''}`
}

/** A table goal's 劣化 in one line: the base and the metrics. */
const degradationRule = rule => `组里 ${rule.base.map(item => `${item.name} = ${item.value}`).join('，')} 的作业是基准，${rule.metrics.join('、')}和它比，正值是劣化、负值是优化${rule.threshold ? `，超过 ${rule.threshold}% 才算` : ''}`

export function goalPage(goal) {
  const { name: _name, doc, changes: _changes, updatedAt: _updatedAt, ...rest } = goal
  return {
    id: `${GOALS}/${segment(goal.name)}`,
    title: goal.name,
    description: firstLine(goal.note),
    body: [
      GOAL_HINT,
      '',
      `- 说明：${goal.note || '（还没有）'}`,
      `- 形式：${goalShape(goal)}`,
      ...(goal.degradation ? [`- 劣化：${degradationRule(goal.degradation)}`] : []),
      `- 适用：${whenText(goal.when)}`,
      '',
      HOW_HEADING,
      '',
      doc || '（空）',
      '',
      jsonBlock(DATA_HEADING, rest),
    ].join('\n'),
  }
}

function parseGoalPage(page) {
  const data = readBlock(page, '定义')
  const doc = section(page.body, HOW_HEADING, DATA_HEADING) ?? ''
  return { ...data, name: String(page.title ?? '').trim(), doc: doc === '（空）' ? '' : doc }
}

// ---------------------------------------------------------------- jobs

export function jobPage(job) {
  const rows = Object.entries(job.cases ?? {})
  // Archived is written deletedAt, the name it had when archiving was 删除, so every version reads it.
  const definition = { conditions: job.conditions, ...(rows.length ? { cases: job.cases } : {}), version: job.version, changes: job.changes, createdAt: job.createdAt ?? null, deletedAt: job.archivedAt ?? null, ...(job.old ? { old: job.old } : {}) }
  return {
    id: `${JOBS}/${job.id}`,
    title: jobLabel(job.conditions),
    description: conditionsText(job.conditions),
    body: [
      JOB_HINT,
      '',
      ...(job.archivedAt ? [isMerged(job) ? `**这个作业已并入别的作业**（${when(job.archivedAt)}），执行历史都移过去了。` : `**这个作业已归档**（${when(job.archivedAt)}），不再测，历史都在；要测它，在夜班页面的作业表里取消归档。`, ''] : []),
      `- 条件：${conditionsText(job.conditions)}`,
      ...rows.map(([name, keys]) => `- 「${name}」测的行：${keys.map(key => Object.values(key).join(' · ')).join('、')}`),
      `- 定义版本：v${job.version}`,
      ...(job.old ? [`- 原来叫：${job.old.name}${job.old.goals.length ? `，自带的目标 ${job.old.goals.map(goal => goal.name).join('、')}` : ''}`] : []),
      '',
      DOC_HEADING,
      '',
      job.doc || '（空）',
      '',
      jsonBlock(DATA_HEADING, definition),
    ].join('\n'),
  }
}

function parseJobPage(id, page) {
  const data = readBlock(page, '定义')
  const doc = section(page.body, DOC_HEADING, DATA_HEADING) ?? ''
  return { ...data, id: id.slice(JOBS.length + 1), doc: doc === '（空）' ? '' : doc }
}

// ------------------------------------------------------------ declined

export function declinedPage(item) {
  return {
    id: `${DECLINED}/${item.id}`,
    title: jobLabel(item.conditions),
    description: firstLine(item.reason),
    body: [
      DECLINED_HINT,
      '',
      `- 条件：${conditionsText(item.conditions)}`,
      `- 为什么不要：${item.reason}`,
      '',
      jsonBlock(DATA_HEADING, { conditions: item.conditions, reason: item.reason, createdAt: item.createdAt ?? null }),
    ].join('\n'),
  }
}

const parseDeclinedPage = (id, page) => ({ ...readBlock(page, '定义'), id: id.slice(DECLINED.length + 1) })

// ---------------------------------------------------------- executions

/** A run small enough for one page: the progress notes and long details go first. */
function compact(run) {
  if (!run || JSON.stringify(run).length <= MAX_RECORD) return run
  const copy = structuredClone(run)
  for (const task of Object.values(copy.tasks)) {
    task.progress = task.progress.slice(-5)
    for (const result of task.results) if (result.details?.length > 20_000) result.details = `${result.details.slice(0, 20_000)}\n…[太长，同步到 wiki 时截断]`
  }
  return copy
}

function taskLines(task, definition) {
  const lines = [`### ${task.title}`, '']
  if (definition?.job) lines.push(`- 作业：${definition.job.name}（${conditionsText(definition.job.conditions)}）`)
  const inputs = Object.entries(task.inputs ?? {})
  if (inputs.length) lines.push(`- 本次输入：${inputs.map(([name, value]) => `${name} = ${value}`).join('；')}`)
  if (task.scope) lines.push(`- 这次只测：${scopeText(task.scope)}`)
  lines.push(`- 结果：${TASK_LABEL[task.status] ?? task.status}${task.outcome ? `（${OUTCOME_LABEL[task.outcome]}）` : ''}${task.ms != null ? `，${Math.round(task.ms / 6_000) / 10} 分钟` : ''}`)
  if (task.revision?.commit) lines.push(`- 代码：${task.revision.branch ? `${task.revision.branch}@` : ''}${task.revision.commit.slice(0, 10)}`)
  for (const [name, result] of Object.entries(task.goals ?? {})) {
    if (!result.rows) {
      lines.push(`- 目标「${name}」：${GOAL_MARK[result.status] ?? ''}${result.value}`)
      continue
    }
    lines.push(`- 目标「${name}」：${GOAL_MARK[result.status] ?? ''}${result.value ?? ''}`)
    for (const [key, row] of Object.entries(result.rows)) lines.push(`  - ${key}：${GOAL_MARK[row.status] ?? ''}${Object.entries(row.values ?? {}).map(([metric, value]) => `${metric} ${value ?? '—'}`).join('，')}`)
  }
  return lines
}

export function executionPage(row, run, me) {
  const origin = row.origin ?? me
  const definitions = new Map((run?.plan?.tasks ?? []).map(task => [task.id, task]))
  const names = [...new Set(row.tasks.map(task => definitions.get(task.id)?.job?.name).filter(Boolean))]
  return {
    id: `${EXECUTIONS}/${row.runId}`,
    title: `${names.length ? names.join('、') : row.summary}（${when(row.endedAt)}）`,
    description: `${origin.user}@${origin.host} · ${RUN_LABEL[row.status] ?? row.status}`,
    body: [
      EXECUTION_HINT,
      '',
      `- 谁跑的：${origin.user}（${origin.host}）`,
      `- 时间：${when(row.startedAt)} – ${when(row.endedAt)}，${RUN_LABEL[row.status] ?? row.status}`,
      `- 计划：${firstLine(row.summary)}`,
      '',
      '## 任务',
      '',
      ...row.tasks.flatMap(task => [...taskLines(task, definitions.get(task.id)), '']),
      ...(run?.finalReport ? ['## 最终报告', '', run.finalReport.trim(), ''] : []),
      jsonBlock(RECORD_HEADING, { row: { ...row, origin }, run: compact(run) }),
    ].join('\n'),
  }
}

function parseExecutionPage(id, page) {
  const { row, run } = readBlock(page, '记录')
  const runId = id.slice(EXECUTIONS.length + 1)
  if (row?.runId !== runId || !Array.isArray(row.tasks)) throw fail('invalid-request', '记录里的 runId 和页面路径对不上')
  if (run && run.id !== runId) throw fail('invalid-request', '记录里的执行和页面路径对不上')
  if (!row.origin?.host) throw fail('invalid-request', '记录里没写是谁跑的（origin）')
  return { row, run: run ?? null }
}

// --------------------------------------------------------- collections

/** A run goes to the wiki once a task of it is filed under a job; one-off work stays here. */
const shared = row => row.tasks.some(task => task.jobId)

/**
 * The five collections over the ledger. `me` ({ user, host }) is who runs
 * this machine: rows from before runs said who ran them were run here.
 */
export function createLedgerCollections({ ledger, me }) {
  /**
   * A collection whose items come from the ledger: every read snapshot is kept
   * under its page hash, so a write can tell the item moved on since that read.
   */
  function over({ prefix, appendOnly = false, list, render, take, drop }) {
    const seen = new Map()
    let queue = Promise.resolve()
    // Reads and writes for this collection are serialized. Each read snapshot is
    // also keyed by its page hash, so a later items() cannot validate a stale take().
    const exclusive = operation => {
      const run = queue.then(operation)
      queue = run.catch(() => undefined)
      return run
    }
    const checkOf = (id, expected) => {
      if (expected === undefined) return null
      if (expected === null) return current => !current
      return current => {
        if (!current) return false
        const snapshot = seen.get(id)?.get(expected)
        return snapshot !== undefined && JSON.stringify(current) === snapshot
      }
    }
    return {
      owns: id => id.startsWith(`${prefix}/`),
      appendOnly,
      exclusive,
      changed: () => {},
      async items() {
        const pages = []
        for (const item of await list()) {
          const page = await render(item)
          let versions = seen.get(page.id)
          if (!versions) {
            versions = new Map()
            seen.set(page.id, versions)
          }
          versions.set(contentHash(page), JSON.stringify(item.key ?? item))
          // A few versions cover in-flight reads without retaining every old page.
          while (versions.size > 10) versions.delete(versions.keys().next().value)
          pages.push(page)
        }
        return pages
      },
      take: (id, page, note, expected) => take(id, page, note, checkOf(id, expected)),
      drop: (id, note, expected) => drop(id, note, checkOf(id, expected)),
    }
  }

  const goals = over({
    prefix: GOALS,
    list: () => ledger.sync.goals(),
    render: goalPage,
    async take(id, page, note, check) {
      const replaces = ledger.sync.goals().find(item => goalPage(item).id === id)?.name ?? null
      const saved = await ledger.sync.putGoal(parseGoalPage(page), { replaces, note, check })
      return saved && goalPage(saved)
    },
    drop: (id, note, check) => {
      const name = ledger.sync.goals().find(item => goalPage(item).id === id)?.name
      return name ? ledger.sync.dropGoal(name, { check }) : true
    },
  })

  const features = over({
    prefix: FEATURES,
    list: () => ledger.sync.features(),
    render: featurePage,
    async take(id, page, note, check) {
      const replaces = ledger.sync.features().find(item => featurePage(item).id === id)?.name ?? null
      const saved = await ledger.sync.putFeature(parseFeaturePage(page), { replaces, note, check })
      return saved && featurePage(saved)
    },
    drop: (id, note, check) => {
      const name = ledger.sync.features().find(item => featurePage(item).id === id)?.name
      return name ? ledger.sync.dropFeature(name, { check }) : true
    },
  })

  const jobs = over({
    prefix: JOBS,
    list: () => ledger.sync.jobs(),
    render: jobPage,
    async take(id, page, note, check) {
      const saved = await ledger.sync.putJob(parseJobPage(id, page), { note, check })
      return saved && jobPage(saved)
    },
    drop: (id, note, check) => ledger.sync.dropJob(id.slice(JOBS.length + 1), { note, check }),
  })

  const declined = over({
    prefix: DECLINED,
    list: () => ledger.sync.declined(),
    render: declinedPage,
    async take(id, page, note, check) {
      const saved = await ledger.sync.putDeclined(parseDeclinedPage(id, page), { check })
      return saved && declinedPage(saved)
    },
    drop: (id, note, check) => ledger.sync.dropDeclined(id.slice(DECLINED.length + 1), { check }),
  })

  const executions = over({
    prefix: EXECUTIONS,
    appendOnly: true,
    // The row is what a write is checked against; the run file only follows it.
    list: async () => {
      const items = []
      for (const row of ledger.sync.rows().filter(shared)) items.push({ key: row, run: await ledger.sync.readRun(row.runId) })
      return items
    },
    render: item => executionPage(item.key, item.run, me),
    async take(id, page, note, check) {
      const { row, run } = parseExecutionPage(id, page)
      const saved = await ledger.sync.putExecution(row, run, { check })
      return saved && executionPage(saved, run ?? await ledger.sync.readRun(saved.runId), me)
    },
    drop: () => true,
  })

  return [features, goals, jobs, declined, executions]
}
