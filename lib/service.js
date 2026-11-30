import { createHash, randomUUID } from 'node:crypto'

import {
  applyReport,
  buildPlan,
  clip,
  countTasks,
  currentRun,
  deadlineKey,
  deadlineOf,
  fail,
  latestResult,
  newRun,
  overdue,
  parseMinutes,
  routerPending,
  runLessons,
  runningRun,
  stageOf,
  summarizeRun,
  taskDefinition,
  text,
} from './model.js'
import { parseJobId } from './ledger.js'

/** How often the Host checks time limits. */
const WATCH_MS = 30_000
/** A Router owing the run something is reminded after this long without progress, then again at each step. */
const STALL_STEPS_MS = [10, 20, 40].map(value => value * 60_000)

const STAGE_LABEL = {
  discuss: '需求讨论',
  review: '计划待用户确认',
  ready: '计划已确认，未在执行',
  running: '执行中',
  accepting: '待验收 / 汇总',
  done: '本轮已完成',
}
const TASK_LABEL = {
  pending: '未下发',
  running: '执行中',
  review: '待验收',
  accepted: '已验收',
  skipped: '已跳过',
  cancelled: '已取消',
}
const RESULT_LABEL = { done: '完成', blocked: '阻塞', failed: '失败' }
const STEP_MARK = { pending: '○', running: '▶', done: '✓', blocked: '⊘', failed: '✗', skipped: '–' }
const RUN_LABEL = { running: '进行中', finished: '已完成', stopped: '已停止' }

const TAG = '【夜班】'

function blocksText(blocks) {
  return (Array.isArray(blocks) ? blocks : [])
    .filter(block => block?.type === 'text')
    .map(block => block.text ?? '')
    .join('\n')
    .trim()
}

function minutes(ms) {
  const value = ms / 60_000
  return value < 10 ? `${Math.max(0.1, Math.round(value * 10) / 10)} 分钟` : `${Math.round(value)} 分钟`
}

/** Measured durations of a run: steps that finished done, tasks up to their first result. */
function measure(run) {
  const tasks = {}
  for (const definition of run.plan.tasks) {
    const taskRun = run.tasks[definition.id]
    const first = taskRun.results[0]
    const steps = {}
    for (const step of definition.steps) {
      const state = taskRun.steps[step.id]
      if (state?.status === 'done' && state.startedAt && state.endedAt) steps[step.id] = state.endedAt - state.startedAt
    }
    tasks[definition.id] = { ms: first && taskRun.startedAt ? first.at - taskRun.startedAt : null, steps }
  }
  return tasks
}

/** "实测 / 时限" lines for every task and step of a run. */
function timingLines(run, measured) {
  const lines = []
  for (const definition of run.plan.tasks) {
    const task = measured[definition.id]
    const limit = definition.limitMinutes ?? definition.steps.reduce((sum, step) => sum + (step.limitMinutes ?? 0), 0)
    lines.push(`- ${definition.title}：${task?.ms != null ? `实测 ${minutes(task.ms)}` : '没有实测'}${limit ? `，时限 ${limit} 分钟` : ''}`)
    for (const step of definition.steps) {
      const ms = task?.steps[step.id]
      lines.push(`  - ${step.title}（${step.id}）：${ms != null ? `实测 ${minutes(ms)}` : '没有实测'}${step.limitMinutes ? `，时限 ${step.limitMinutes} 分钟` : ''}`)
    }
  }
  return lines
}

const OUTCOME_TEXT = { done: '完成', blocked: '阻塞', failed: '失败' }
const ROW_STATUS = { pending: '未下发', running: '执行中', review: '待验收', accepted: '已验收', skipped: '已跳过', cancelled: '已取消', done: '完成', blocked: '阻塞', failed: '失败' }

/** One task or step of a ledger row in words: outcome and duration. */
function rowCell(item) {
  const status = item.outcome ? `${ROW_STATUS[item.status] ?? item.status}（${OUTCOME_TEXT[item.outcome]}）` : ROW_STATUS[item.status] ?? item.status
  return item.ms != null ? `${status}，${minutes(item.ms)}` : status
}

/** A ledger row's tasks and steps, one line each. */
function rowLines(row, indent = '') {
  return row.tasks.flatMap(task => [
    `${indent}- ${task.title}（${task.id}）：${rowCell(task)}`,
    ...task.steps.map(step => `${indent}  - ${step.title}（${step.id}）：${rowCell(step)}`),
  ])
}

const when = at => (at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '—')
const rowHead = row => `${row.ordinal ? `作业第 ${row.ordinal} 次执行` : `Session 的第 ${row.number} 轮`}（${when(row.endedAt)} 结束，${row.status === 'finished' ? '已完成' : '已停止'}，runId ${row.runId}）`

// ------------------------------------------------------------ projections

function projectTask(definition, taskRun) {
  const steps = definition.steps.map(step => {
    const state = taskRun?.steps[step.id] ?? { status: 'pending', summary: '', at: null, startedAt: null, endedAt: null }
    return { ...step, ...state, deadline: taskRun && state.status === 'running' ? deadlineOf(definition, taskRun, step) : null }
  })
  if (!taskRun) return { ...definition, steps, status: null }
  return {
    ...definition,
    steps,
    status: taskRun.status,
    outcome: latestResult(taskRun)?.kind ?? null,
    results: taskRun.results,
    progress: taskRun.progress.slice(-20),
    followups: taskRun.followups,
    review: taskRun.review,
    error: taskRun.error,
    worker: taskRun.worker,
    extensions: taskRun.extensions ?? [],
    deadline: taskRun.status === 'running' && taskRun.results.length === 0 ? deadlineOf(definition, taskRun) : null,
    startedAt: taskRun.startedAt,
    updatedAt: taskRun.updatedAt,
  }
}

function projectPlan(plan) {
  return { ...plan, tasks: plan.tasks.map(task => projectTask(task, null)) }
}

function projectRun(run) {
  const { tasks, ...plan } = run.plan
  return {
    id: run.id,
    number: run.number,
    status: run.status,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    finalReport: run.finalReport,
    plan,
    counts: countTasks(run),
    tasks: tasks.map(task => projectTask(task, run.tasks[task.id])),
  }
}

/** The compact, readable state the Router reasons over. */
function statusText(record, taskId, ledger) {
  const stage = stageOf(record)
  const { plan } = record
  const run = currentRun(record)
  const lines = [`阶段：${STAGE_LABEL[stage]}`]
  if (!plan) {
    lines.push('还没有计划。和用户讨论清楚后用 nightshift_plan 保存。')
    return lines.join('\n')
  }
  lines.push(`计划 v${plan.version}（${plan.status === 'draft' ? '草稿，等待用户在面板确认' : '已确认'}）：${plan.summary}`)
  if (plan.templates.length > 0) lines.push(`引用模板：${plan.templates.map(item => `${item.name}（${item.templateId}）`).join('、')}`)
  lines.push(plan.job ? `作业：${plan.job.name}（${plan.job.id}）` : '作业：未归入作业（归档到「其他」）')
  lines.push(run ? `执行：第 ${run.number} 轮，${RUN_LABEL[run.status]}` : '执行：当前计划版本尚未开始')
  if (record.schedule) lines.push(`每日定时：${record.schedule.time}（${record.schedule.timeZone}）`)
  const base = taskId ? null : ledger.baseline({ jobId: plan.job?.id ?? null, planId: plan.id, excludeRunId: run?.id ?? null })
  if (base) {
    lines.push(`对照（${plan.job ? '同一作业' : '同一计划'}最近一次完成的执行）：${rowHead(base)}${base.sessionId && base.sessionId !== record.sessionId ? `，来自另一个 Session` : ''}：`, ...rowLines(base, '  '))
  }

  const definitions = run ? run.plan.tasks : plan.tasks
  const selected = taskId ? definitions.filter(task => task.id === taskId) : definitions
  if (taskId && selected.length === 0) throw fail('unknown-task', `没有任务 ${taskId}`)
  lines.push('', '任务：')
  for (const definition of selected) {
    const task = run?.tasks[definition.id]
    const result = task ? latestResult(task) : null
    const head = [
      `- ${definition.id}「${definition.title}」`,
      task ? TASK_LABEL[task.status] : '',
      result ? `· 最新结果 v${result.version} ${RESULT_LABEL[result.kind]}${result.synthetic ? '（Worker 未调用 report，框架记录）' : ''}` : '',
      definition.dependsOn.length > 0 ? `· 依赖 ${definition.dependsOn.join(', ')}` : '',
      task?.worker ? `· Worker ${task.worker.name}` : '',
    ].filter(Boolean).join(' ')
    lines.push(head)
    if (definition.steps.length > 0) {
      lines.push(`  步骤：${definition.steps.map(step => {
        const state = task?.steps[step.id]
        const timing = state?.status === 'running' && state.startedAt
          ? `（已进行 ${minutes(Date.now() - state.startedAt)}${(deadlineOf(definition, task, step) ?? Infinity) < Date.now() ? '，已超时限' : step.limitMinutes ? `，时限 ${step.limitMinutes} 分钟` : ''}）`
          : ''
        return `${STEP_MARK[state?.status ?? 'pending']}${step.id}${timing}`
      }).join(' ')}`)
    }
    if (!taskId) {
      if (result) lines.push(`  结果摘要：${clip(result.summary, 300)}`)
      if (task?.error) lines.push(`  错误：${task.error}`)
      continue
    }
    lines.push(`  用户原话：${definition.originalPrompt}`, `  目标：${definition.goal}`, `  交付物：${definition.deliverables.join('；')}`)
    for (const step of definition.steps) {
      const state = task?.steps[step.id]
      const timing = [
        step.limitMinutes ? `时限 ${step.limitMinutes} 分钟${step.limitBasis ? `，依据：${step.limitBasis}` : ''}` : '',
        state?.startedAt ? `用时 ${minutes((state.endedAt ?? Date.now()) - state.startedAt)}` : '',
      ].filter(Boolean).join('，')
      lines.push(`  · ${step.id}「${step.title}」${state?.status ?? 'pending'}${timing ? `（${timing}）` : ''}${state?.summary ? `：${state.summary}` : ''}`)
    }
    for (const item of task?.extensions ?? []) {
      lines.push(`  延长时限：${item.stepId ?? '整个任务'} 再给 ${item.minutes} 分钟${item.reason ? `（${item.reason}）` : ''}`)
    }
    for (const item of task?.results ?? []) {
      lines.push('', `  结果 v${item.version}（${RESULT_LABEL[item.kind]}${item.synthetic ? '，框架记录' : ''}）`, `  摘要：${item.summary}`)
      if (item.details) lines.push(`  详情：\n${item.details}`)
      if (item.artifacts.length > 0) lines.push(`  产物：${item.artifacts.map(a => `${a.label} → ${a.target}`).join('；')}`)
      if (item.issues.length > 0) lines.push(`  问题：${item.issues.join('；')}`)
      if (item.lessons?.length > 0) lines.push(`  经验：${item.lessons.join('；')}`)
    }
    for (const item of task?.followups ?? []) lines.push(`  追问：${item.text}`)
    if (task?.review) lines.push(`  ${task.status === 'skipped' ? '跳过原因' : '验收意见'}：${task.review.notes || '（无）'}`)
    if (task?.error) lines.push(`  错误：${task.error}`)
  }

  if (run?.status === 'running' && !taskId) {
    const dispatchable = definitions
      .filter(task => run.tasks[task.id].status === 'pending')
      .filter(task => task.dependsOn.every(id => run.tasks[id].status === 'accepted'))
      .map(task => task.id)
    const reviewing = definitions.filter(task => run.tasks[task.id].status === 'review').map(task => task.id)
    lines.push('')
    if (dispatchable.length > 0) lines.push(`依赖已满足、可下发：${dispatchable.join(', ')}`)
    if (reviewing.length > 0) lines.push(`等待你验收：${reviewing.join(', ')}`)
    if (Object.values(run.tasks).every(task => ['accepted', 'skipped'].includes(task.status))) {
      lines.push('全部任务已验收或跳过，可以用 nightshift_finish 提交最终报告。')
    }
  }
  if (record.notice) lines.push('', `注意：有一条框架通知没有送达你：${record.notice.error}`)
  return lines.join('\n')
}

/** The dispatch prompt: everything a Worker needs, nothing about other tasks' internals. */
function workerBrief(run, definition) {
  const section = (title, body) => (body ? `## ${title}\n${body}` : '')
  const dependencies = definition.dependsOn.map(id => {
    const upstream = run.plan.tasks.find(task => task.id === id)
    const result = latestResult(run.tasks[id])
    return [
      `### ${id}「${upstream?.title ?? id}」${result ? `— 结果 v${result.version}（${RESULT_LABEL[result.kind]}）` : ''}`,
      result?.summary ?? '',
      result?.details ? clip(result.details, 6_000) : '',
      result?.artifacts.length ? `产物：${result.artifacts.map(a => `${a.label} → ${a.target}`).join('；')}` : '',
    ].filter(Boolean).join('\n')
  }).join('\n\n')
  const steps = definition.steps.map(step => [
    `- ${step.id}：${step.title}${step.dependsOn.length > 0 ? `（在 ${step.dependsOn.join(', ')} 之后）` : ''}`,
    step.detail ? `  ${step.detail.replace(/\n/g, '\n  ')}` : '',
  ].filter(Boolean).join('\n')).join('\n')
  const templates = run.plan.templates.map(item => `- ${item.name}（templateId: ${item.templateId}）`).join('\n')
  return [
    `你是夜班的 Worker，负责任务 ${definition.id}「${definition.title}」。`,
    section('用户原话', definition.originalPrompt),
    section('目标', definition.goal),
    section('交付物', definition.deliverables.map((item, index) => `${index + 1}. ${item}`).join('\n')),
    section('子步骤（用 nightshift_report 的 steps 实时汇报）', steps),
    section('前置任务结果', dependencies),
    section('参考模板（开始前先用 nightshift_template_read 读取）', templates),
    section('整体需求背景', run.plan.requirement),
  ].filter(Boolean).join('\n\n')
}

// ---------------------------------------------------------------- service

export function createService({ store, ledger, templates, host, logger }) {
  let closed = false

  function requireEntered(record) {
    if (record?.entered !== true) throw fail('not-entered', '当前 Session 不在夜班模式；请用户输入 /nightshift 进入')
  }

  function requireRunning(record) {
    const run = runningRun(record)
    if (!run) throw fail('invalid-state', '当前没有进行中的执行轮次（需要时先调用 nightshift_begin）')
    return run
  }

  function taskOf(run, taskId) {
    const task = run.tasks[String(taskId ?? '')]
    if (!task) throw fail('unknown-task', `没有任务 ${taskId}`)
    return task
  }

  /**
   * Tell the Router a fact. A failed delivery is kept on the record (merged
   * with any earlier undelivered one) so the panel can show it and retry.
   */
  async function notify(sessionId, message) {
    if (closed || store.peek(sessionId)?.entered !== true) return false
    try {
      await host.prompt(sessionId, message)
      return true
    } catch (cause) {
      const error = String(cause?.message ?? cause)
      logger?.warn?.(`dsh-nightshift: 通知 Router 失败：${error}`)
      await store.mutate(sessionId, record => {
        const textSoFar = record.notice ? `${record.notice.text}\n\n` : ''
        record.notice = { id: randomUUID(), text: `${textSoFar}${message}`, error, at: Date.now() }
      }).catch(persistError => logger?.warn?.(`dsh-nightshift: 通知失败记录写入失败：${persistError?.message ?? persistError}`))
      return false
    }
  }

  // ---------------------------------------------------------- reads

  function view(sessionId) {
    const record = store.get(sessionId)
    const worker = store.workerOf(sessionId)
    const entered = record.entered === true
    const stage = stageOf(record)
    const run = currentRun(record)
    const running = Boolean(runningRun(record))
    return {
      sessionId,
      role: worker ? 'worker' : entered ? 'router' : 'idle',
      workerOf: worker ? { routerSessionId: worker.sessionId, taskId: worker.taskId } : null,
      entered,
      stage,
      plan: record.plan ? projectPlan(record.plan) : null,
      run: run ? projectRun(run) : null,
      runCount: record.runCount,
      schedule: record.schedule,
      notice: record.notice ? { error: record.notice.error, at: record.notice.at } : null,
      history: ledger.list({ sessionId }),
      /** What the current plan is compared with: the job's (or plan's) latest finished run, not this one. */
      baseline: record.plan ? ledger.baseline({ jobId: record.plan.job?.id ?? null, planId: record.plan.id, excludeRunId: run?.id ?? null }) : null,
      can: {
        confirm: entered && stage === 'review',
        start: entered && (stage === 'ready' || stage === 'done'),
        stop: running,
        fresh: entered && !running && Boolean(record.plan),
        exit: entered && !running,
        schedule: entered && record.plan?.status === 'confirmed',
        notify: entered && Boolean(record.notice),
      },
      updatedAt: record.updatedAt,
    }
  }

  /** Any ended run in the ledger, whichever Session ran it. */
  async function runDetail(runId) {
    const row = ledger.row(String(runId ?? ''))
    if (!row) throw fail('unknown-run', '没有这条历史记录')
    return { ...projectRun(await store.readRun(row.runId)), sessionId: row.sessionId, jobId: row.jobId, ordinal: row.ordinal }
  }

  /** Index an ended run; the run file is already written. */
  async function file(sessionId, run) {
    try {
      await ledger.record(summarizeRun(run, sessionId))
    } catch (cause) {
      logger?.warn?.(`dsh-nightshift: 第 ${run.number} 轮写入全局记录失败：${cause?.message ?? cause}`)
    }
  }

  function routerStatus(routerId, taskId) {
    const record = store.get(routerId)
    requireEntered(record)
    return statusText(record, taskId ? String(taskId) : null, ledger)
  }

  /** The shared page: every job with its runs, 其他, and what is running in any Session. */
  function overview() {
    const running = store.sessions().filter(record => runningRun(record)).map(record => {
      const { run } = record
      return {
        sessionId: record.sessionId,
        runId: run.id,
        number: run.number,
        jobId: run.plan.job?.id ?? null,
        summary: run.plan.summary,
        startedAt: run.startedAt,
        counts: countTasks(run),
        active: run.plan.tasks.filter(task => run.tasks[task.id].status === 'running').map(task => task.title),
      }
    })
    const jobs = ledger.jobs().map(job => ({ ...job, runs: ledger.list({ jobId: job.id }) }))
    jobs.sort((a, b) => (b.runs[0]?.endedAt ?? b.updatedAt) - (a.runs[0]?.endedAt ?? a.updatedAt))
    return { jobs, other: ledger.list({ jobId: null }), running }
  }

  /** Jobs with their latest run, plus what is running right now in any Session. */
  function jobsText(query) {
    const needle = String(query ?? '').trim().toLowerCase()
    const all = ledger.jobs().filter(job => !needle || `${job.id} ${job.name} ${job.description}`.toLowerCase().includes(needle))
    const lines = []
    if (all.length === 0) lines.push(needle ? '没有匹配的作业。' : '还没有作业。')
    for (const job of all) {
      const rows = ledger.list({ jobId: job.id })
      const latest = rows[0]
      lines.push(`- ${job.id} · ${job.name}${job.description ? ` — ${job.description}` : ''}`)
      lines.push(latest ? `  共 ${rows.length} 轮；最近：${rowHead(latest)}，已验收 ${latest.counts.accepted}/${latest.counts.total}${latest.counts.failed + latest.counts.blocked > 0 ? `，失败/阻塞 ${latest.counts.failed + latest.counts.blocked}` : ''}` : '  还没有执行记录')
    }
    const running = store.sessions().filter(record => runningRun(record))
    if (running.length > 0) {
      lines.push('', '正在执行：')
      for (const record of running) {
        const { run } = record
        const active = run.plan.tasks.filter(task => run.tasks[task.id].status === 'running').map(task => task.title)
        lines.push(`- ${run.plan.job ? `作业「${run.plan.job.name}」` : '未归入作业'}：${clip(run.plan.summary, 80)}（Session ${record.sessionId}，第 ${run.number} 轮${active.length ? `，执行中：${active.join('、')}` : ''}）`)
      }
    }
    if (!needle) {
      const other = ledger.list({ jobId: null })
      if (other.length > 0) lines.push('', `未归入作业的执行（「其他」）共 ${other.length} 轮，可用 nightshift_history 不带 job_id 查看。`)
    }
    return lines.join('\n')
  }

  /** A job's runs (or 其他's), or one run's full record (optionally one task). */
  async function historyText({ jobId, runId, taskId, limit }) {
    if (runId) {
      const row = ledger.row(String(runId))
      if (!row) throw fail('unknown-run', `没有执行记录 ${runId}`)
      const run = await store.readRun(row.runId)
      const lines = [`${rowHead(row)}${row.jobId ? `，作业 ${row.jobId}` : '，未归入作业'}，Session ${row.sessionId ?? '未知'}`, `计划 v${run.plan.version}：${run.plan.summary}`]
      const tasks = taskId ? run.plan.tasks.filter(task => task.id === taskId) : run.plan.tasks
      if (taskId && tasks.length === 0) throw fail('unknown-task', `那一轮没有任务 ${taskId}`)
      for (const definition of tasks) {
        const task = run.tasks[definition.id]
        lines.push('', `- ${definition.id}「${definition.title}」${ROW_STATUS[task.status]}`)
        for (const step of definition.steps) {
          const state = task.steps[step.id]
          lines.push(`  · ${step.id}「${step.title}」${state?.status ?? 'pending'}${state?.startedAt && state.endedAt ? `（用时 ${minutes(state.endedAt - state.startedAt)}）` : ''}${state?.summary ? `：${state.summary}` : ''}`)
        }
        const result = latestResult(task)
        if (result) {
          lines.push(`  结果 v${result.version}（${RESULT_LABEL[result.kind]}）：${result.summary}`)
          if (taskId && result.details) lines.push(`  详情：\n${result.details}`)
          if (result.issues.length > 0) lines.push(`  问题：${result.issues.join('；')}`)
        }
        if (task.review) lines.push(`  ${task.status === 'skipped' ? '跳过原因' : '验收意见'}：${task.review.notes || '（无）'}`)
      }
      if (!taskId && run.finalReport) lines.push('', '最终报告：', run.finalReport)
      return lines.join('\n')
    }
    const id = jobId ? parseJobId(jobId, 'job_id') : null
    if (id) ledger.requireJob(id)
    const rows = ledger.list({ jobId: id }).slice(0, Math.min(Math.max(Number(limit) || 5, 1), 20))
    if (rows.length === 0) return id ? `作业 ${id} 还没有执行记录。` : '「其他」里没有执行记录。'
    return rows.flatMap(row => [
      `${rowHead(row)}${id ? '' : `：${clip(row.summary, 80)}`}`,
      ...rowLines(row, '  '),
    ]).join('\n')
  }

  async function saveJob(input) {
    const create = !ledger.job(String(input?.job_id ?? '').trim())
    const job = await ledger.saveJob({ id: input?.job_id, name: input?.name, description: input?.description, create })
    const runIds = Array.isArray(input?.attach_runs) ? input.attach_runs.map(String) : []
    const moved = runIds.length > 0 ? await ledger.attach(job.id, runIds) : []
    return `已${create ? '新建' : '更新'}作业「${job.name}」（${job.id}）${moved.length ? `，并把 ${moved.length} 轮旧执行归入其中` : ''}。`
  }

  // -------------------------------------------------- user controls

  async function enter(sessionId) {
    await store.mutate(sessionId, record => {
      record.entered = true
    })
    return view(sessionId)
  }

  async function exit(sessionId) {
    await store.mutate(sessionId, record => {
      if (runningRun(record)) throw fail('invalid-state', '本轮仍在执行，请先停止再退出')
      record.entered = false
    })
    return view(sessionId)
  }

  /** `/nightshift <需求>`: the requirement is an ordinary user message. */
  async function deliver(sessionId, message) {
    await host.prompt(sessionId, text(message, '需求', { max: 50_000 }))
  }

  async function confirm(sessionId, planId, version) {
    await store.mutate(sessionId, record => {
      requireEntered(record)
      const { plan } = record
      if (!plan || plan.id !== planId || plan.version !== Number(version)) throw fail('stale-plan', '计划已更新，请查看最新版本后再确认')
      if (plan.status !== 'draft') throw fail('invalid-state', '这个计划版本已经确认过了')
      plan.status = 'confirmed'
      plan.confirmedAt = Date.now()
    })
    return view(sessionId)
  }

  /** The user's start intent, relayed to the Router. The Router begins the run. */
  async function start(sessionId, planId, version) {
    const record = store.get(sessionId)
    requireEntered(record)
    const { plan } = record
    if (!plan || plan.id !== planId || plan.version !== Number(version)) throw fail('stale-plan', '计划已更新，请刷新后再开始')
    const stage = stageOf(record)
    if (stage !== 'ready' && stage !== 'done') throw fail('invalid-state', '当前计划不在可开始的状态')
    await host.prompt(sessionId, `${TAG}用户在面板点击了「${stage === 'done' ? '再次执行' : '开始执行'}」：计划 v${plan.version}「${clip(plan.summary, 80)}」，共 ${plan.tasks.length} 项任务。`)
    return view(sessionId)
  }

  /** The user's safety valve: end the run, cancel in-flight tasks, interrupt everyone. */
  async function stop(sessionId) {
    const interrupted = []
    const ended = await store.mutate(sessionId, async record => {
      const run = runningRun(record)
      if (!run) throw fail('invalid-state', '没有进行中的执行')
      const now = Date.now()
      for (const task of Object.values(run.tasks)) {
        if (task.status !== 'running' && task.status !== 'review') continue
        if (task.status === 'running' && task.worker) interrupted.push(task.worker.sessionId)
        task.status = 'cancelled'
        task.error = '用户停止了本轮执行'
        task.updatedAt = now
      }
      run.status = 'stopped'
      run.endedAt = now
      await store.archiveRun(run)
      return run
    })
    await file(sessionId, ended)
    host.cancel(sessionId)
    const unreachable = interrupted.filter(id => !host.interrupt(id))
    return { ...view(sessionId), unreachable }
  }

  async function fresh(sessionId) {
    await store.mutate(sessionId, record => {
      requireEntered(record)
      if (runningRun(record)) throw fail('invalid-state', '本轮仍在执行，请先停止')
      record.plan = null
      record.run = null
    })
    return view(sessionId)
  }

  async function retryNotice(sessionId) {
    const record = store.get(sessionId)
    requireEntered(record)
    if (!record.notice) return view(sessionId)
    await host.prompt(sessionId, record.notice.text)
    await store.mutate(sessionId, draft => {
      if (draft.notice?.id === record.notice.id) draft.notice = null
    })
    return view(sessionId)
  }

  async function schedule(sessionId, time, timeZone) {
    const record = store.get(sessionId)
    requireEntered(record)
    if (record.plan?.status !== 'confirmed') throw fail('invalid-state', '请先确认计划再设置每日定时')
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(time))) throw fail('invalid-request', '时间格式应为 HH:mm')
    const zone = String(timeZone || 'Asia/Shanghai')
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone })
    } catch {
      throw fail('invalid-request', `不认识的时区 ${zone}`)
    }
    const id = await host.upsertDaily({
      id: record.schedule?.id,
      sessionId,
      title: `夜班 · ${clip(record.plan.summary, 60)}`,
      prompt: `${TAG}每日定时（${time} ${zone}）已触发。`,
      time,
      timeZone: zone,
    })
    try {
      await store.mutate(sessionId, draft => {
        requireEntered(draft)
        draft.schedule = { id, time, timeZone: zone }
      })
    } catch (cause) {
      const off = await host.deactivate(id, sessionId)
      throw fail(cause?.code ?? 'internal', `${cause?.message ?? cause}；${off ? '已停用刚保存的定时' : `请到 DSH 定时列表手动停用 ${id}`}`)
    }
    return view(sessionId)
  }

  async function unschedule(sessionId) {
    const record = store.get(sessionId)
    if (!record.schedule) return view(sessionId)
    if (!(await host.deactivate(record.schedule.id, sessionId))) {
      throw fail('unavailable', `无法确认定时已停用，请到 DSH 定时列表检查 ${record.schedule.id}`)
    }
    await store.mutate(sessionId, draft => {
      draft.schedule = null
    })
    return view(sessionId)
  }

  // ------------------------------------------------------ Router tools

  async function resolveTemplates(input) {
    if (input === undefined || input === null) return []
    if (!Array.isArray(input)) throw fail('invalid-request', 'templates 必须是数组')
    const ids = [...new Set(input.map(item => String(item?.templateId ?? item ?? '').trim()).filter(Boolean))]
    const resolved = []
    for (const id of ids) {
      const record = await templates.read(id)
      resolved.push({ templateId: record.id, name: record.name })
    }
    return resolved
  }

  /**
   * The job a plan names: an existing one by id, or a new one (id + name) that
   * is created now. Omitted or null: no job, the run is filed under 其他.
   */
  async function resolveJob(input) {
    if (input === undefined || input === null || input === '') return null
    if (typeof input !== 'object') throw fail('invalid-request', 'job 必须是 { id } 或 { id, name, description }')
    const id = parseJobId(input.id, 'job.id')
    const existing = ledger.job(id)
    if (existing) return { id, name: existing.name, created: false }
    if (!input.name) throw fail('unknown-job', `没有作业 ${id}；新建作业时同时给出 name（和 description）`)
    const created = await ledger.saveJob({ id, name: input.name, description: input.description ?? '', create: true })
    return { id, name: created.name, created: true }
  }

  async function savePlan(routerId, input) {
    requireEntered(store.peek(routerId))
    const resolved = await resolveTemplates(input?.templates)
    // Checked before the job is created, so a refused save leaves no job behind.
    if (runningRun(store.peek(routerId))) throw fail('invalid-state', '本轮仍在执行，不能修改计划；需要改计划请先完成本轮或让用户停止')
    buildPlan(input, null, resolved)
    const job = await resolveJob(input?.job)
    const plan = await store.mutate(routerId, record => {
      requireEntered(record)
      if (runningRun(record)) throw fail('invalid-state', '本轮仍在执行，不能修改计划；需要改计划请先完成本轮或让用户停止')
      record.plan = buildPlan(input, record.plan, resolved, job ? { id: job.id, name: job.name } : null)
      return record.plan
    })
    const steps = plan.tasks.reduce((sum, task) => sum + task.steps.length, 0)
    const filed = job ? `归入作业「${job.name}」${job.created ? '（新建）' : ''}` : '未归入作业'
    return `已保存计划 v${plan.version}（${plan.tasks.length} 项任务、${steps} 个子步骤，${filed}），等待用户在右侧面板确认。`
  }

  /**
   * Save, as this Session's draft, the plan an earlier run executed: the run
   * named, or a job's latest run from any Session. It keeps the job and the
   * task and step ids, so the new run lines up with the old ones. Templates
   * deleted since are left out. The plan is returned whole for the Router to
   * adapt and save again.
   */
  async function copyPlan(routerId, source) {
    const value = String(source ?? '').trim()
    if (!value) throw fail('invalid-request', '缺少 source：执行记录 id 或作业 id')
    let row = ledger.row(value)
    if (!row) {
      const jobId = parseJobId(value, 'source')
      ledger.requireJob(jobId)
      row = ledger.list({ jobId })[0]
      if (!row) throw fail('unknown-run', `作业 ${jobId} 还没有执行过，没有计划可以带出`)
    }
    const { plan } = await store.readRun(row.runId)
    const kept = []
    const dropped = []
    for (const item of plan.templates) {
      try {
        kept.push((await templates.read(item.templateId)).id)
      } catch (cause) {
        if (cause?.code !== 'unknown-template') throw cause
        dropped.push(item.name)
      }
    }
    const input = {
      requirement: plan.requirement,
      summary: plan.summary,
      templates: kept,
      ...(plan.job ? { job: { id: plan.job.id } } : {}),
      tasks: plan.tasks,
    }
    const saved = await savePlan(routerId, input)
    return [
      `带出的是${rowHead(row)}在 Session ${row.sessionId ?? '未知'} 里执行的计划 v${plan.version}。`,
      saved,
      dropped.length > 0 ? `这些参考模板已被删除，没有带入：${dropped.join('、')}。` : '',
      '下面是带出的计划。按这次的情况（机器、commit、用例、时限）改好后，用 nightshift_plan 整份保存；同一项工作保持原来的 id。',
      JSON.stringify(input, null, 2),
    ].filter(Boolean).join('\n')
  }

  async function begin(routerId) {
    const run = await store.mutate(routerId, record => {
      requireEntered(record)
      if (record.plan?.status !== 'confirmed') throw fail('invalid-state', '当前计划还没有经过用户确认')
      if (runningRun(record)) throw fail('invalid-state', `第 ${record.run.number} 轮仍在执行`)
      record.runCount += 1
      record.run = newRun(record.plan, record.runCount)
      return record.run
    })
    const ready = run.plan.tasks.filter(task => task.dependsOn.length === 0).map(task => task.id)
    return `已开始第 ${run.number} 轮（计划 v${run.plan.version}，${run.plan.tasks.length} 项任务）。无依赖的任务：${ready.join(', ')}。`
  }

  async function dispatch(routerId, taskId, { parent, signal, restart = false }) {
    if (!parent) throw fail('invalid-request', '下发需要调用方 Agent')
    const childId = `nightshift-${randomUUID()}`
    const prepared = await store.mutate(routerId, record => {
      requireEntered(record)
      const run = requireRunning(record)
      const definition = taskDefinition(run, String(taskId ?? ''))
      const task = taskOf(run, definition.id)
      const replacing = restart && (task.status === 'running' || task.status === 'review')
      if (task.status !== 'pending' && !replacing) {
        throw fail('invalid-state', `任务 ${definition.id} 当前为「${TASK_LABEL[task.status]}」，不能下发${task.status === 'running' || task.status === 'review' ? '（原 Worker 已失效时可用 restart=true 重新下发）' : ''}`)
      }
      for (const id of definition.dependsOn) {
        if (run.tasks[id].status !== 'accepted') throw fail('invalid-state', `依赖 ${id} 尚未验收（当前「${TASK_LABEL[run.tasks[id].status]}」）`)
      }
      const digest = createHash('sha256').update(`${run.id}:${definition.id}:${childId}`).digest('hex').slice(0, 8)
      const name = `nw-${definition.id.slice(0, 20)}-${digest}`
      const previous = replacing ? task.worker?.sessionId ?? null : null
      task.status = 'running'
      task.worker = { sessionId: childId, name }
      task.error = null
      task.startedAt = Date.now()
      task.updatedAt = task.startedAt
      return { runId: run.id, name, title: definition.title, brief: workerBrief(run, definition), previous }
    })
    if (prepared.previous) host.interrupt(prepared.previous)

    let started
    try {
      started = await host.spawn({ parent, childId, name: prepared.name, label: prepared.title, prompt: prepared.brief, signal })
    } catch (cause) {
      await store.mutate(routerId, record => {
        const task = record.run?.id === prepared.runId ? record.run.tasks[taskId] : null
        if (task?.worker?.sessionId !== childId || task.status !== 'running') return
        task.status = 'pending'
        task.worker = null
        task.error = `Worker 启动失败：${cause?.message ?? cause}`
      })
      throw cause
    }
    void Promise.resolve(started?.result)
      .then(
        result => settle(routerId, prepared.runId, taskId, childId, result),
        cause => settle(routerId, prepared.runId, taskId, childId, { stopReason: 'error', diagnostic: String(cause?.message ?? cause) }),
      )
      .catch(cause => logger?.warn?.(`dsh-nightshift: 回收 Worker ${prepared.name} 失败：${cause?.stack ?? cause}`))

    // The user may have stopped the run while the Worker was starting.
    const run = store.peek(routerId)?.run
    const task = run?.id === prepared.runId ? run.tasks[taskId] : null
    if (run?.status !== 'running' || task?.worker?.sessionId !== childId || task.status !== 'running') {
      host.interrupt(childId)
      return `任务 ${taskId} 在启动期间被用户停止，Worker 已中断。`
    }
    return `已把任务 ${taskId}「${prepared.title}」下发给 Worker ${prepared.name}。`
  }

  /** A Worker's activation ended. If it never reported a result, record its final answer as one. */
  async function settle(routerId, runId, taskId, workerId, result) {
    if (closed) return
    let message = null
    await store.mutate(routerId, record => {
      const run = record.run
      const task = run?.id === runId && run.status === 'running' ? run.tasks[taskId] : null
      if (task?.worker?.sessionId !== workerId || task.status !== 'running') return
      const output = blocksText(result?.output)
      const stopReason = result?.stopReason ?? 'completed'
      const kind = stopReason === 'completed' ? 'done' : 'failed'
      const at = Date.now()
      const version = task.results.length + 1
      task.results.push({
        id: randomUUID(),
        version,
        kind,
        summary: clip(output || `Worker 已结束（${stopReason}），没有给出结果`, 12_000),
        details: '',
        artifacts: [],
        issues: result?.diagnostic ? [String(result.diagnostic)] : [],
        synthetic: true,
        at,
      })
      task.status = 'review'
      task.error = result?.diagnostic ? String(result.diagnostic) : null
      task.updatedAt = at
      const title = taskDefinition(run, taskId).title
      message = `${TAG}任务 ${taskId}「${title}」的 Worker 已结束（${stopReason}），但没有调用 nightshift_report。框架把它的最终回答记为结果 v${version}（${RESULT_LABEL[kind]}），等待你验收。`
    })
    if (message) await notify(routerId, message)
  }

  async function followup(routerId, taskId, message, { parent, signal }) {
    const body = text(message, 'message', { max: 50_000 })
    if (!parent) throw fail('invalid-request', '追问需要调用方 Agent')
    const prepared = await store.mutate(routerId, record => {
      requireEntered(record)
      const run = requireRunning(record)
      const task = taskOf(run, taskId)
      if (!task.worker || (task.status !== 'running' && task.status !== 'review')) {
        throw fail('invalid-state', `任务 ${taskId} 当前为「${TASK_LABEL[task.status]}」，没有可追问的 Worker`)
      }
      const entry = { id: randomUUID(), text: body, at: Date.now() }
      task.followups.push(entry)
      const previous = task.status
      task.status = 'running'
      task.review = null
      task.updatedAt = entry.at
      return { runId: run.id, workerId: task.worker.sessionId, followupId: entry.id, previous }
    })
    try {
      await host.send(parent, prepared.workerId, `【Router 追问】\n${body}\n\n请在当前任务上继续，完成后用 nightshift_report 提交新的结果。`, signal)
    } catch (cause) {
      await store.mutate(routerId, record => {
        const task = record.run?.id === prepared.runId ? record.run.tasks[taskId] : null
        if (!task || task.worker?.sessionId !== prepared.workerId) return
        task.followups = task.followups.filter(item => item.id !== prepared.followupId)
        if (task.status === 'running') task.status = prepared.previous
        task.error = `追问发送失败：${cause?.message ?? cause}`
      })
      throw cause
    }
    const task = store.peek(routerId)?.run?.tasks?.[taskId]
    if (task?.status === 'cancelled') {
      host.interrupt(prepared.workerId)
      return `追问送达时本轮已被用户停止，Worker 已中断。`
    }
    return `已向任务 ${taskId} 的 Worker 发送追问，新的结果到达时会通知你。`
  }

  function closingHint(run) {
    const open = Object.entries(run.tasks).filter(([, task]) => !['accepted', 'skipped'].includes(task.status))
    return open.length === 0
      ? '全部任务已验收或跳过，可以用 nightshift_finish 提交最终报告。'
      : `还有 ${open.length} 项未处理：${open.map(([id, task]) => `${id}（${TASK_LABEL[task.status]}）`).join('、')}。`
  }

  async function accept(routerId, taskId, notes) {
    const comment = text(notes, 'notes', { optional: true })
    const run = await store.mutate(routerId, record => {
      requireEntered(record)
      const current = requireRunning(record)
      const task = taskOf(current, taskId)
      if (task.status !== 'review') throw fail('invalid-state', `任务 ${taskId} 当前为「${TASK_LABEL[task.status]}」，没有待验收的结果`)
      task.status = 'accepted'
      task.review = { notes: comment, at: Date.now() }
      task.updatedAt = task.review.at
      return current
    })
    return `已验收任务 ${taskId}。${closingHint(run)}`
  }

  async function skip(routerId, taskId, reason) {
    const note = text(reason, 'reason', { max: 4_000 })
    let interrupt = null
    const run = await store.mutate(routerId, record => {
      requireEntered(record)
      const current = requireRunning(record)
      const task = taskOf(current, taskId)
      if (task.status !== 'pending' && task.status !== 'running') {
        throw fail('invalid-state', `任务 ${taskId} 当前为「${TASK_LABEL[task.status]}」，只能跳过未下发或执行中的任务`)
      }
      if (task.status === 'running') interrupt = task.worker?.sessionId ?? null
      task.status = 'skipped'
      task.review = { notes: note, at: Date.now() }
      task.updatedAt = task.review.at
      return current
    })
    if (interrupt) host.interrupt(interrupt)
    return `已跳过任务 ${taskId}${interrupt ? '，其 Worker 已中断' : ''}。${closingHint(run)}`
  }

  async function finish(routerId, report) {
    const finalReport = text(report, 'report', { max: 200_000 })
    const run = await store.mutate(routerId, async record => {
      requireEntered(record)
      const current = requireRunning(record)
      const open = Object.entries(current.tasks).filter(([, task]) => !['accepted', 'skipped'].includes(task.status))
      if (open.length > 0) throw fail('invalid-state', `还有任务未处理：${open.map(([id]) => id).join(', ')}`)
      current.status = 'finished'
      current.finalReport = finalReport
      current.endedAt = Date.now()
      await store.archiveRun(current)
      return current
    })
    await file(routerId, run)
    const lessons = runLessons(run)
    const base = ledger.baseline({ jobId: run.plan.job?.id ?? null, planId: run.plan.id, excludeRunId: run.id })
    return [
      `第 ${run.number} 轮已完成，最终报告已保存到面板。`,
      ...(base ? ['', `和上一次完成的执行对照：${rowHead(base)}：`, ...rowLines(base), '本轮：', ...rowLines(summarizeRun(run)), '如果最终报告里还没写和上一次相比的变化（结论、失败项、耗时），在给用户的摘要里补上；是不是退化由你判断。'] : []),
      lessons.length > 0 ? `本轮 Worker 提交了 ${lessons.length} 条经验：` : '本轮 Worker 没有提交经验。',
      ...lessons.map(item => `- ${item.title}：${item.lesson}`),
      '',
      '本轮实测耗时（和你设的时限对照）：',
      ...timingLines(run, measure(run)),
      '',
      '请在给用户的摘要里提出模板改动（更新哪份模板或新建哪份、加改哪些内容）：经验之外，也判断哪些耗时和环境无关、哪些取决于机器或用例，把值得留下的典型耗时连同它的条件写进去。用户在对话里同意后再用 nightshift_template_save 写入。',
    ].join('\n')
  }

  /** Move a running step's (or the task's) deadline to `value` minutes from now. */
  async function extend(routerId, taskId, stepId, value, reason) {
    const extra = parseMinutes(value, 'minutes')
    const note = text(reason, 'reason', { max: 2_000, optional: true })
    const target = await store.mutate(routerId, record => {
      requireEntered(record)
      const run = requireRunning(record)
      const definition = taskDefinition(run, String(taskId ?? ''))
      const task = taskOf(run, definition.id)
      if (task.status !== 'running') throw fail('invalid-state', `任务 ${definition.id} 当前为「${TASK_LABEL[task.status]}」，不在执行中`)
      const step = stepId ? definition.steps.find(item => item.id === stepId) : null
      if (stepId && !step) throw fail('invalid-request', `任务 ${definition.id} 没有子步骤 ${stepId}`)
      if (step && task.steps[step.id]?.status !== 'running') throw fail('invalid-state', `子步骤 ${stepId} 不在进行中`)
      const at = Date.now()
      task.extensions = [...(task.extensions ?? []), {
        stepId: step?.id ?? null,
        startedAt: step ? task.steps[step.id].startedAt : task.startedAt,
        minutes: extra,
        reason: note,
        at,
        deadline: at + extra * 60_000,
      }].slice(-50)
      return step ? `子步骤「${step.title}」` : `任务「${definition.title}」`
    })
    return `已把${target}的时限延长到 ${extra} 分钟后。到时仍未完成会再提醒你。`
  }

  // ---------------------------------------------------------- watching

  /** Last time each Router called a Nightshift tool, for spotting a stalled Router. */
  const routerSeen = new Map()

  /** Every running run: deadlines first, then whether its Router has gone quiet. */
  async function watch(now = Date.now()) {
    for (const record of store.sessions()) {
      const run = record.entered ? runningRun(record) : null
      if (!run) continue
      await watchDeadlines(record, run, now)
      const latest = runningRun(store.peek(record.sessionId) ?? {})
      if (latest?.id === run.id) await watchRouter(record.sessionId, latest, now)
    }
  }

  /** Tell the Router once about every running step or task past its deadline. */
  async function watchDeadlines(record, run, now) {
    const due = overdue(run, now)
    if (due.length === 0) return
    await store.mutate(record.sessionId, draft => {
      if (draft.run?.id !== run.id) return
      for (const item of due) {
        const task = draft.run.tasks[item.definition.id]
        task.alerted = { ...task.alerted, [deadlineKey(item.step?.id, item.deadline)]: now }
      }
    })
    const lines = due.map(item => {
      const task = run.tasks[item.definition.id]
      const last = task.progress.at(-1)
      const what = item.step ? `子步骤「${item.step.title}」（${item.step.id}）` : '整个任务（还没有提交结果）'
      const basis = item.step ? item.step.limitBasis : item.definition.limitBasis || (item.definition.limitMinutes ? '' : '各子步骤时限之和')
      const limit = task.extensions?.some(entry => entry.deadline === item.deadline)
        ? '已超过你延长后的时限'
        : `时限 ${minutes(item.deadline - item.startedAt)}${basis ? `（依据：${basis}）` : ''}`
      return [
        `- 任务 ${item.definition.id}「${item.definition.title}」的${what}已进行 ${minutes(now - item.startedAt)}，${limit}。`,
        last ? `  Worker 最近一条进度（${minutes(now - last.at)}前）：${clip(last.summary, 300)}` : '  Worker 还没有汇报过进度。',
      ].join('\n')
    })
    await notify(record.sessionId, [
      `${TAG}以下工作超过了你设的时限：`,
      ...lines,
      '请先直接查看现场（机器状态、进程、日志），判断是慢还是卡住：只是慢，用 nightshift_extend 给出新的时限；卡住了，用 nightshift_dispatch restart=true 重新下发或 nightshift_skip。需要改动现场的操作交给 Worker。',
    ].join('\n'))
  }

  /**
   * The Router owes the run something (a review, a dispatch while nothing
   * runs, the final report) and neither it nor the run has moved for a while:
   * remind it at 10, 20 and 40 minutes. A queued reminder also starts a new
   * turn if the Router's last one died.
   */
  async function watchRouter(sessionId, run, now) {
    const pending = routerPending(run)
    if (!pending) return
    const since = Math.max(pending.since, routerSeen.get(sessionId) ?? 0)
    const quiet = now - since
    const level = STALL_STEPS_MS.filter(step => quiet >= step).length
    const sent = run.routerNudge?.since === since ? run.routerNudge.level : 0
    if (level <= sent) return
    await store.mutate(sessionId, draft => {
      if (draft.run?.id === run.id) draft.run.routerNudge = { since, level, at: now }
    })
    const owed = [
      pending.review.length > 0 ? `待验收：${pending.review.map(task => `${task.id}「${task.title}」`).join('、')}` : '',
      pending.dispatchable.length > 0 ? `没有任务在执行，可下发：${pending.dispatchable.map(task => `${task.id}「${task.title}」`).join('、')}` : '',
      pending.closed ? '全部任务已验收或跳过，还没有写最终报告' : '',
    ].filter(Boolean)
    await notify(sessionId, `${TAG}本轮有事等你处理，已 ${minutes(quiet)}没有进展：${owed.join('；')}。请用 nightshift_status 查看后继续；如果你正在处理，可以忽略这条。`)
  }

  let watching = false
  const timer = setInterval(() => {
    if (watching || closed) return
    watching = true
    watch()
      .catch(cause => logger?.warn?.(`dsh-nightshift: 检查时限失败：${cause?.message ?? cause}`))
      .finally(() => { watching = false })
  }, WATCH_MS)
  timer.unref?.()

  // --------------------------------------------------------- Worker tool

  async function report(workerSessionId, input) {
    const owner = store.workerOf(workerSessionId)
    if (!owner) throw fail('worker-only', '当前 Session 不是夜班的 Worker')
    let message = null
    const result = await store.mutate(owner.sessionId, record => {
      const run = record.run
      if (run?.id !== owner.runId || run.status !== 'running') throw fail('invalid-state', '这一轮已经结束，不再接收报告')
      const task = run.tasks[owner.taskId]
      if (task.worker?.sessionId !== workerSessionId) throw fail('invalid-state', '该任务已交给新的 Worker，本 Session 的报告不再接收')
      if (task.status !== 'running' && task.status !== 'review') throw fail('invalid-state', `任务已${TASK_LABEL[task.status]}，不再接收报告`)
      const definition = taskDefinition(run, owner.taskId)
      const stored = applyReport(task, definition, input)
      if (stored) {
        message = `${TAG}任务 ${definition.id}「${definition.title}」提交了结果 v${stored.version}（${RESULT_LABEL[stored.kind]}）：${clip(stored.summary, 300)}`
      }
      return stored
    })
    if (!result) return '进度已记录。'
    const delivered = await notify(owner.sessionId, message)
    return delivered
      ? `结果 v${result.version} 已提交，Router 会进行验收。请用一句话结束本次执行。`
      : `结果 v${result.version} 已保存，但通知 Router 失败（用户可在面板重试）。请用一句话结束本次执行。`
  }

  // ------------------------------------------------------------ startup

  /** After a Host restart, tell each Router which tasks were mid-flight. */
  async function recover() {
    for (const record of store.sessions()) {
      const run = runningRun(record)
      if (!record.entered || !run) continue
      const running = run.plan.tasks.filter(task => run.tasks[task.id].status === 'running')
      if (running.length === 0) continue
      await notify(record.sessionId, `${TAG}宿主已重启。重启前仍在执行的任务：${running.map(task => `${task.id}「${task.title}」`).join('、')}。它们的 Worker 可能已经中断。`)
    }
  }

  return {
    view,
    runDetail,
    routerStatus,
    overview,
    jobsText,
    historyText,
    saveJob,
    enter,
    exit,
    deliver,
    confirm,
    start,
    stop,
    fresh,
    retryNotice,
    schedule,
    unschedule,
    savePlan,
    copyPlan,
    begin,
    dispatch,
    followup,
    accept,
    skip,
    finish,
    report,
    recover,
    isEntered: sessionId => store.peek(sessionId)?.entered === true,
    workerOf: sessionId => store.workerOf(sessionId),
    extend,
    noteRouter: sessionId => routerSeen.set(sessionId, Date.now()),
    watch,
    close() {
      closed = true
      clearInterval(timer)
    },
  }
}
