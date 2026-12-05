import { composeScript, splitScript } from './knowledge-store.js'
import { fail } from './model.js'
import { scopeText } from './scope.js'
import { isTableGoal, tableCases, tableKeys } from './table-goal.js'

/**
 * The job table as wiki pages, so the team shares it: three collections for
 * `knowledge-sync.js`, beside the knowledge base.
 *
 * - `特性/<名称>`: a feature, plain Markdown anyone can edit: what it stands
 *   for, then a 「每次执行要填」 section with how its input is filled (no
 *   section: none is asked).
 * - `作业/<id>`: a job. Its 「作业文档」 section is the job's document, edited
 *   as Markdown; its last code block is the rest of the definition as JSON
 *   (name, service, conditions, goals, version, change log); what lies
 *   between is drawn from that block and only read by people.
 * - `执行记录/<runId>`: an ended run with work filed under a job, written by
 *   the machine that ran it (`origin`): readable above, its ledger row and
 *   whole record as JSON in the last code block. Append-only: a run let go
 *   here (each job keeps its newest) leaves its page alone.
 *
 * A page is drawn from its item alone, so it reads the same each time and
 * only a real change is one. Local items written from pages are checked
 * against what `items()` read: one changed since is left to the next sync.
 */

export const FEATURES = '特性'
export const JOBS = '作业'
export const EXECUTIONS = '执行记录'

const INPUT_HEADING = '## 每次执行要填'
const DOC_HEADING = '## 作业文档'
const DATA_HEADING = '## 定义（夜班读这一块）'
const RECORD_HEADING = '## 记录（夜班读这一块）'
const FEATURE_HINT = '> 夜班的特性，团队共用：作业条件里用这个名称的，都按这里的说明。写了「每次执行要填」一节，用这个条件的作业每次执行都要填它；删掉这一节就不用填。改这里就是改所有用它的作业，先和大家商量。'
const JOB_HINT = '> 夜班的作业定义，团队共用。「作业文档」一节可以直接改；最下面的代码块是结构化的定义（名称、服务、条件、目标），夜班按它执行，改的时候要守 JSON 格式。其余部分照定义生成，在这里改不算数。'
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
    body: [FEATURE_HINT, '', feature.note || '（还没有说明）', ...(feature.input ? ['', INPUT_HEADING, '', feature.input] : []), ''].join('\n'),
  }
}

function parseFeaturePage(page) {
  const lines = String(page.body ?? '').replace(/\r\n/g, '\n').split('\n')
  while (lines.length && (lines[0].startsWith('>') || !lines[0].trim())) lines.shift()
  const body = lines.join('\n')
  const at = lines.findIndex(line => line.trim() === INPUT_HEADING)
  const note = (at === -1 ? body : lines.slice(0, at).join('\n')).trim()
  return { name: String(page.title ?? '').trim(), note: note === '（还没有说明）' ? '' : note, input: section(body, INPUT_HEADING) ?? '' }
}

// ---------------------------------------------------------------- jobs

function goalLine(goal) {
  if (!isTableGoal(goal)) return `- ${goal.name}${goal.note ? `：${goal.note}` : ''}`
  const cases = tableCases(goal).map(key => tableKeys(goal).map(column => key[column.name]).join(' · '))
  const metrics = goal.metrics.map(metric => `${metric.name}${metric.unit ? ` ${metric.unit}` : ''}${metric.better ? `（越${metric.better === 'lower' ? '低' : '高'}越好）` : ''}`).join('、')
  return `- ${goal.name}（表格目标）：key 列 ${tableKeys(goal).map(column => column.name).join(' + ')}；${cases.length ? `行 ${cases.join('、')}` : '行不固定'}；指标 ${metrics}${goal.note ? `。${goal.note}` : ''}`
}

export function jobPage(job) {
  const definition = { name: job.name, service: job.service, conditions: job.conditions, goals: job.goals, version: job.version, changes: job.changes, createdAt: job.createdAt ?? null, deletedAt: job.deletedAt ?? null }
  const values = job.conditions.map(item => item.value).join(' · ')
  return {
    id: `${JOBS}/${job.id}`,
    title: `${job.name}${values ? `（${values}）` : ''}`,
    description: job.service || '',
    body: [
      JOB_HINT,
      '',
      ...(job.deletedAt ? [`**这个作业已删除**（${when(job.deletedAt)}），历史都在，可以在夜班页面的「回收站」里恢复。`, ''] : []),
      `- 服务：${job.service || '（未写）'}`,
      `- 条件：${conditionsText(job.conditions)}`,
      `- 定义版本：v${job.version}`,
      '',
      '## 目标',
      '',
      ...(job.goals.length ? job.goals.map(goalLine) : ['（还没有）']),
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
 * The three collections over the ledger. `me` ({ user, host }) is who runs
 * this machine: rows from before runs said who ran them were run here.
 */
export function createLedgerCollections({ ledger, me }) {
  /**
   * A collection whose items come from the ledger: `seen` keeps each item as
   * `items()` read it, so a write can tell the item moved on since.
   */
  function over({ prefix, appendOnly = false, list, render, take, drop }) {
    const seen = new Map()
    const checkOf = (id, expected) => (expected === undefined ? null : current => (current ? JSON.stringify(current) === seen.get(id) : !seen.has(id)))
    return {
      owns: id => id.startsWith(`${prefix}/`),
      appendOnly,
      exclusive: operation => operation(),
      changed: () => {},
      async items() {
        seen.clear()
        const pages = []
        for (const item of await list()) {
          const page = await render(item)
          seen.set(page.id, JSON.stringify(item.key ?? item))
          pages.push(page)
        }
        return pages
      },
      take: (id, page, note, expected) => take(id, page, note, checkOf(id, expected)),
      drop: (id, note, expected) => drop(id, note, checkOf(id, expected)),
    }
  }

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

  return [features, jobs, executions]
}
