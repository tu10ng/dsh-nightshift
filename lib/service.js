import { createHash, randomUUID } from 'node:crypto'

const ACTIVE_TASKS = new Set(['running', 'reported'])
const REPORT_KINDS = new Set(['progress', 'ready', 'blocked', 'failed'])

/**
 * Slot (substep) statuses.
 *
 * A slot is one concrete substep the Router cut out of this run's task, so the
 * vocabulary is execution progress only: `completed` means "this substep's work
 * was done", never "the test passed" and never "the Router accepted it". An
 * explicitly out-of-scope or user-gated substep stays `pending` or becomes
 * `skipped` with a reason; nothing forces every slot green before acceptance.
 */
const STEP_STATUSES = new Set(['pending', 'running', 'completed', 'blocked', 'failed', 'skipped', 'cancelled'])
const MAX_STEPS_PER_TASK = 32
const MAX_STEP_UPDATES = 50
const MAX_TEMPLATES = 32
/** One slot's reported summary is a progress line, not a report body. */
const MAX_STEP_SUMMARY = 2_000
/**
 * The panel view is re-sent on every state frame, so it carries only the tail of
 * each slot's update log; `updateCount` keeps the total honest. The on-disk log
 * keeps up to MAX_STEP_UPDATES, and `GET /history` returns all of it.
 */
const VIEW_STEP_UPDATES = 10

function error(code, message) {
  const value = new Error(message)
  value.code = code
  return value
}

function text(value, field, { optional = false, max = 20_000 } = {}) {
  const result = String(value ?? '').trim()
  if (!optional && !result) throw error('invalid-request', `${field} 不能为空`)
  if (result.length > max) throw error('invalid-request', `${field} 超过 ${max} 字符限制`)
  return result
}

function clip(value, max) {
  const raw = String(value ?? '')
  return raw.length > max ? `${raw.slice(0, max)}\n\n[内容过长，已截断；完整材料请通过 artifacts 引用]` : raw
}

/**
 * Stable identity of one completed run.
 *
 * A plan keeps its id across versions and across repeated runs of the same
 * version, so `plan.id` alone identifies a *plan*, not a history entry. The
 * composite `id::version::run::completedAt` is unique per finished run, is
 * derived from fields v1 already stored (so legacy histories need no
 * migration), and is computed identically in the fold, the request, and the
 * Host lookup.
 */
function historyKey(item) {
  return `${String(item?.id ?? 'plan')}::v${Number(item?.version ?? 0)}::r${Number(item?.run ?? 0)}::${Number(item?.completedAt ?? 0)}`
}

function historyEntry(router) {
  if (!router.plan) return null
  return {
    id: router.plan.id,
    version: router.plan.version,
    run: router.run ?? 0,
    summary: router.plan.summary,
    requirement: router.requirement,
    templates: planTemplates(router.plan),
    tasks: router.plan.tasks,
    finalReport: router.finalReport,
    completedAt: Date.now(),
  }
}

/** The active plan's tasks as a plain list. */
function tasksOf(router) {
  return Array.isArray(router?.plan?.tasks) ? router.plan.tasks : []
}

/** Tasks that are executing or waiting for acceptance. */
function activeTasks(router) {
  return tasksOf(router).filter(task => ACTIVE_TASKS.has(task.status))
}

/**
 * History for the right column: the facts the collapsed fold needs. The full
 * entry (report bodies, issues, evidence, follow-ups, acceptance notes) stays in
 * state.json and is read on demand through `GET /history`.
 */
function compactHistory(item) {
  return {
    /** Unambiguous per-run identity, used from the fold to `GET /history`. */
    hid: historyKey(item),
    id: item.id,
    version: item.version,
    run: item.run ?? 0,
    summary: item.summary ?? '',
    requirement: item.requirement ?? '',
    completedAt: item.completedAt ?? null,
    hasFinalReport: typeof item.finalReport === 'string' && item.finalReport !== '',
    templates: planTemplates(item),
    taskCount: Array.isArray(item.tasks) ? item.tasks.length : 0,
    tasks: (Array.isArray(item.tasks) ? item.tasks : []).map(task => {
      const reports = Array.isArray(task.reports) ? task.reports : []
      const latest = reports.length > 0 ? reports[reports.length - 1] : null
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        workerName: task.workerName ?? null,
        deliverables: Array.isArray(task.deliverables) ? task.deliverables : [],
        dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn : [],
        reportCount: reports.length,
        steps: taskSteps(task).map(step => ({
          id: step.id,
          title: step.title,
          status: step.status ?? 'pending',
          latestSummary: step.latestSummary ?? '',
          updatedAt: step.updatedAt ?? null,
        })),
        latest: latest === null ? null : {
          version: latest.version,
          kind: latest.kind,
          summary: latest.summary,
          at: latest.at,
        },
      }
    }),
  }
}

/** The stored history entry, complete, for an explicit read of one run. */
function fullHistory(item) {
  return {
    hid: historyKey(item),
    id: item.id,
    version: item.version,
    run: item.run ?? 0,
    summary: item.summary ?? '',
    requirement: item.requirement ?? '',
    completedAt: item.completedAt ?? null,
    finalReport: item.finalReport ?? null,
    templates: planTemplates(item),
    tasks: (Array.isArray(item.tasks) ? item.tasks : []).map(task => ({
      id: task.id,
      title: task.title,
      goal: task.goal ?? '',
      deliverables: Array.isArray(task.deliverables) ? task.deliverables : [],
      dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn : [],
      steps: taskSteps(task).map(step => ({
        id: step.id,
        title: step.title,
        detail: step.detail ?? '',
        dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn : [],
        status: step.status ?? 'pending',
        latestSummary: step.latestSummary ?? '',
        updatedAt: step.updatedAt ?? null,
        updates: Array.isArray(step.updates) ? step.updates : [],
      })),
      status: task.status,
      workerName: task.workerName ?? null,
      workerSessionId: task.workerSessionId ?? null,
      acceptanceNotes: task.acceptanceNotes ?? null,
      error: task.error ?? null,
      followups: Array.isArray(task.followups) ? task.followups : [],
      reports: Array.isArray(task.reports) ? task.reports : [],
      updatedAt: task.updatedAt ?? null,
    })),
  }
}

/** The substeps (slots) declared for one task; a legacy task simply has none. */
function taskSteps(task) {
  return Array.isArray(task?.steps) ? task.steps : []
}

/** The Markdown prompt-template references a plan was written with. */
function planTemplates(plan) {
  return Array.isArray(plan?.templates) ? plan.templates : []
}

/**
 * Project one plan for the panel.
 *
 * Only the tail of every slot's update log is sent, with the true total beside
 * it: the panel is re-rendered on every state frame, and a chatty Worker must not
 * be able to grow each frame without bound. Nothing is dropped from disk.
 */
function trimPlanForView(plan) {
  if (!plan || !Array.isArray(plan.tasks)) return plan
  return {
    ...plan,
    tasks: plan.tasks.map(task => (Array.isArray(task.steps)
      ? {
        ...task,
        steps: task.steps.map(step => {
          const updates = Array.isArray(step.updates) ? step.updates : []
          return {
            ...step,
            updates: updates.slice(-VIEW_STEP_UPDATES),
            updateCount: updates.length,
          }
        }),
      }
      : task)),
  }
}

/**
 * Reject a dependency graph containing a cycle.
 *
 * Tasks and a task's own substeps have the same shape, so they share one check
 * instead of two near-copies.
 * @param ids - every node id in the graph.
 * @param dependenciesOf - the outgoing dependency ids of one node.
 * @param label - what is being checked, for the error message.
 */
function assertAcyclic(ids, dependenciesOf, label) {
  const visiting = new Set()
  const visited = new Set()
  function visit(id) {
    if (visiting.has(id)) throw error('invalid-request', `${label}存在环：${id}`)
    if (visited.has(id)) return
    visiting.add(id)
    for (const dependency of dependenciesOf(id)) visit(dependency)
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of ids) visit(id)
}

/**
 * Validate one task's substeps.
 *
 * Omitted/empty means "this task has no slots"; the shape is never invented, so
 * a legacy task stays slot-less instead of reading as an empty-but-real plan.
 * Only the definition is accepted here: status fields are always derived from
 * Worker reports, never set by whoever wrote the plan.
 */
function validateSteps(input, label) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw error('invalid-request', `${label} 必须是数组`)
  if (input.length > MAX_STEPS_PER_TASK) {
    throw error('invalid-request', `${label} 最多 ${MAX_STEPS_PER_TASK} 项子步骤`)
  }
  const ids = new Set()
  const steps = input.map((item, index) => {
    const field = `${label}[${index}]`
    const id = text(item?.id, `${field}.id`, { max: 48 })
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      throw error('invalid-request', `子步骤 id「${id}」只能包含小写字母、数字和连字符`)
    }
    if (ids.has(id)) throw error('invalid-request', `${label} 中子步骤 id「${id}」重复`)
    ids.add(id)
    const dependsOn = Array.isArray(item?.dependsOn) ? item.dependsOn.map(value => String(value)) : []
    return {
      id,
      title: text(item?.title, `${field}.title`, { max: 200 }),
      detail: text(item?.detail, `${field}.detail`, { optional: true, max: 4_000 }),
      dependsOn,
      status: 'pending',
      latestSummary: '',
      updatedAt: null,
      updates: [],
    }
  })
  const byId = new Map(steps.map(step => [step.id, step]))
  for (const step of steps) {
    for (const dependency of step.dependsOn) {
      if (!byId.has(dependency)) {
        throw error('invalid-request', `子步骤「${step.id}」依赖未知子步骤「${dependency}」`)
      }
      if (dependency === step.id) throw error('invalid-request', `子步骤「${step.id}」不能依赖自身`)
    }
  }
  assertAcyclic(steps.map(step => step.id), id => byId.get(id).dependsOn, '子步骤依赖')
  return steps
}

/**
 * Resolve the plan-level prompt-template references against the plugin's own
 * Markdown store.
 *
 * A 0.4.0 plan cites templates as `{ templateId }` only. Every id is resolved
 * before the plan is written and the display name at that moment is snapshotted,
 * so a plan keeps showing what the Router actually read even after the user
 * renames the template; an unknown id fails the whole save instead of storing a
 * dangling reference. The 0.3.0 `{ name, memoryName, path }` form is legacy data:
 * old plans, history entries and Worker prompts still display it read-only, but a
 * new plan cannot create it and nothing ever resolves it.
 */
async function resolvePlanTemplates(templateStore, input) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw error('invalid-request', 'templates 必须是数组')
  if (input.length > MAX_TEMPLATES) {
    throw error('invalid-request', `templates 最多 ${MAX_TEMPLATES} 项`)
  }
  if (!templateStore) throw error('internal', '插件内部模板库不可用')
  const seen = new Set()
  const resolved = []
  for (const [index, item] of input.entries()) {
    const field = `templates[${index}]`
    if (item?.memoryName !== undefined || item?.path !== undefined) {
      throw error('invalid-request', `${field} 不再接受 memoryName/path：请改用 templateId 引用插件自己的模板（旧计划里的外部引用只读保留，不再解析）`)
    }
    const templateId = text(item?.templateId, `${field}.templateId`, { max: 128 })
    if (seen.has(templateId)) continue
    seen.add(templateId)
    let record
    try {
      record = await templateStore.read(templateId)
    } catch (cause) {
      if (cause?.code === 'unknown-template') {
        throw error('unknown-template', `${field}: 模板 ${templateId} 不存在；先用 nightwatch_templates 列出，或用 nightwatch_template_save 新建`)
      }
      if (cause?.code === 'invalid-template-id') {
        throw error('invalid-request', `${field}: templateId「${templateId}」不合法`)
      }
      throw cause
    }
    resolved.push({ templateId: record.id, name: record.name })
  }
  return resolved
}

/** A new run starts every slot over; a completed run's slot state is not reused. */
function resetStep(step) {
  return { ...step, status: 'pending', latestSummary: '', updatedAt: null, updates: [] }
}

/** Reset one task for a new run, keeping its definition (and its slot list). */
function resetTaskProgress(task) {
  const reset = {
    ...task,
    status: 'ready',
    workerName: null,
    workerSessionId: null,
    acceptanceNotes: null,
    reports: [],
    followups: [],
    error: null,
    updatedAt: Date.now(),
  }
  if (Array.isArray(task.steps)) reset.steps = task.steps.map(resetStep)
  return reset
}

/**
 * Validate one report's slot updates against that task's own substeps.
 *
 * Called inside the report transaction and before the report is appended, so an
 * illegal batch (unknown step id, bad status) writes nothing at all.
 * @param task - the Worker's task.
 * @param input - the tool's `stepUpdates`.
 * @returns normalized updates, in the order the Worker sent them.
 */
function prepareStepUpdates(task, input) {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw error('invalid-request', 'stepUpdates 必须是数组')
  if (input.length === 0) return []
  if (input.length > 50) throw error('invalid-request', 'stepUpdates 一次最多 50 条')
  const steps = taskSteps(task)
  if (steps.length === 0) throw error('invalid-request', '该任务没有子步骤（槽位），不需要 stepUpdates')
  const known = new Set(steps.map(step => step.id))
  return input.map((item, index) => {
    const field = `stepUpdates[${index}]`
    const stepId = text(item?.stepId, `${field}.stepId`, { max: 48 })
    if (!known.has(stepId)) throw error('unknown-step', `任务没有子步骤 ${stepId}`)
    const status = text(item?.status, `${field}.status`, { max: 20 })
    if (!STEP_STATUSES.has(status)) throw error('invalid-request', `不支持的子步骤状态 ${status}`)
    return { stepId, status, summary: clip(String(item?.summary ?? '').trim(), MAX_STEP_SUMMARY) }
  })
}

/**
 * Apply validated slot updates to a task.
 *
 * Each slot keeps only its own latest state plus a bounded update log; the
 * update names the report it came from, so the slot can be traced back to that
 * report, its artifacts and its issues without copying the report body.
 */
function applyStepUpdates(task, updates, reportId, at) {
  for (const update of updates) {
    const step = task.steps.find(item => item.id === update.stepId)
    if (!step) continue
    step.status = update.status
    step.latestSummary = update.summary
    step.updatedAt = at
    if (!Array.isArray(step.updates)) step.updates = []
    step.updates.push({ at, status: update.status, summary: update.summary, reportId })
    if (step.updates.length > MAX_STEP_UPDATES) step.updates = step.updates.slice(-MAX_STEP_UPDATES)
  }
}

function validateTasks(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > 64) {
    throw error('invalid-request', 'tasks 必须包含 1–64 项任务')
  }
  const ids = new Set()
  const tasks = input.map((item, index) => {
    const id = text(item?.id, `tasks[${index}].id`, { max: 48 })
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      throw error('invalid-request', `任务 id「${id}」只能包含小写字母、数字和连字符`)
    }
    if (ids.has(id)) throw error('invalid-request', `任务 id「${id}」重复`)
    ids.add(id)
    const deliverables = Array.isArray(item?.deliverables)
      ? item.deliverables.map((value, i) => text(value, `tasks[${index}].deliverables[${i}]`, { max: 2_000 }))
      : []
    if (!deliverables.length) throw error('invalid-request', `任务「${id}」必须声明至少一项交付物`)
    const dependsOn = Array.isArray(item?.dependsOn)
      ? item.dependsOn.map(value => String(value))
      : []
    const steps = validateSteps(item?.steps, `tasks[${index}].steps`)
    return {
      id,
      title: text(item?.title, `tasks[${index}].title`, { max: 200 }),
      goal: text(item?.goal, `tasks[${index}].goal`, { max: 20_000 }),
      deliverables,
      dependsOn,
      steps,
      status: 'ready',
      workerName: null,
      workerSessionId: null,
      acceptanceNotes: null,
      reports: [],
      followups: [],
      error: null,
      updatedAt: Date.now(),
    }
  })
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) throw error('invalid-request', `任务「${task.id}」依赖未知任务「${dependency}」`)
      if (dependency === task.id) throw error('invalid-request', `任务「${task.id}」不能依赖自身`)
    }
  }
  const byId = new Map(tasks.map(task => [task.id, task]))
  assertAcyclic(tasks.map(task => task.id), id => byId.get(id).dependsOn, '任务依赖')
  return tasks
}

function blocksText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks.filter(block => block?.type === 'text').map(block => block.text ?? '').join('\n').trim()
}

/** Domain operations shared by model tools, user-only HTTP actions and the /nightwatch command. */
export function createService({ ctx, store, templateStore, logger }) {
  // Sessions whose tasks were still `running` when this Host started: announced
  // once during apply, never from a read path.
  const interrupted = new Set(store.activeRouters()
    .filter(router => router.plan?.tasks?.some(task => task.status === 'running' && task.workerSessionId))
    .map(router => router.sessionId))
  let disposed = false

  function host(name) {
    try {
      return (ctx?.root ?? ctx)?.get?.(name) ?? ctx?.get?.(name)
    } catch {
      return undefined
    }
  }

  /**
   * Ask the host to interrupt one Worker Session.
   *
   * Returns whether the request was actually issued — callers must not claim a
   * Worker was stopped when the interrupt could not even be sent.
   * @param subagents - the host subagent service.
   * @param workerSessionId - the bound Worker Session.
   * @returns true when the interrupt call was issued without throwing.
   */
  function interruptWorker(subagents, workerSessionId) {
    if (!workerSessionId || typeof subagents?.interrupt !== 'function') return false
    try {
      const result = subagents.interrupt(workerSessionId, { kind: 'user' })
      if (result && typeof result.then === 'function') {
        void Promise.resolve(result).catch(cause => {
          logger?.warn?.(`dsh-nightwatch: 中断 ${workerSessionId} 的异步结果失败：${cause?.message ?? cause}`)
        })
      }
      return true
    } catch (cause) {
      logger?.warn?.(`dsh-nightwatch: 中断 ${workerSessionId} 失败：${cause?.message ?? cause}`)
      return false
    }
  }

  async function promptRouter(routerId, value, mode = 'queue') {
    const controller = host('sessionController')
    if (typeof controller?.prompt !== 'function') throw error('session-unavailable', '宿主没有 sessionController.prompt')
    await controller.prompt({
      requestId: randomUUID(),
      sessionId: routerId,
      mode,
      content: [{ type: 'text', text: value }],
    }, new AbortController().signal)
  }

  /**
   * Wake the Router. A failure is durable and visible: the notification text and
   * the failure reason live in the record until a later attempt succeeds, so the
   * panel can show a persistent warning and offer a fenced retry.
   *
   * Every failure bumps `noticeRevision`. A success clears the marker only if the
   * revision is still the one it started with, so a failure that lands while a
   * notification is in flight is never erased by the older call's success.
   */
  async function notifyRouter(routerId, value) {
    if (!store.enteredOf(routerId)) return false
    const before = store.peek(routerId)?.noticeRevision ?? 0
    try {
      await promptRouter(routerId, value)
      const current = store.peek(routerId)
      if (current?.noticePending === true && (current.noticeRevision ?? 0) === before) {
        await store.mutate(routerId, router => {
          // Re-check inside the transaction: a newer failure may have won the race.
          if ((router.noticeRevision ?? 0) !== before) return null
          router.noticePending = false
          router.noticeText = null
          router.noticeError = null
          router.noticeFailedAt = null
          return null
        })
      }
      return true
    } catch (cause) {
      const reason = String(cause?.message ?? cause)
      logger?.warn?.(`dsh-nightwatch: Router 通知失败，结果已持久化：${reason}`)
      try {
        await store.mutate(routerId, router => {
          router.noticePending = true
          router.noticeText = value
          router.noticeError = reason
          router.noticeFailedAt = Date.now()
          router.noticeRevision = (Number(router.noticeRevision) || 0) + 1
          return null
        })
      } catch (persistError) {
        logger?.warn?.(`dsh-nightwatch: 通知失败标记落库失败：${persistError?.message ?? persistError}`)
      }
      return false
    }
  }

  /**
   * Retry the pending Router notification after a failure. User-initiated, so it
   * runs through the same fenced HTTP route as every other panel action.
   *
   * The marker is cleared only when it is still the exact one this call retried:
   * a failure recorded while the retry was in flight stays pending, and the panel
   * keeps showing it.
   */
  async function retryNotice(sessionId) {
    const record = await store.get(sessionId)
    if (record.noticePending !== true) return view(sessionId)
    if (record.entered !== true) {
      throw error('not-entered', '当前 Session 不在夜间巡航模式，无法重试唤醒；进入巡航后结果仍会保留')
    }
    const revision = Number(record.noticeRevision) || 0
    const text = typeof record.noticeText === 'string' && record.noticeText
      ? record.noticeText
      : '[Nightwatch] 之前有一次结果通知失败。请用 nightwatch_status 读取最新状态并继续处理。'
    await promptRouter(sessionId, text)
    await store.mutate(sessionId, router => {
      if ((Number(router.noticeRevision) || 0) !== revision) return null
      router.noticePending = false
      router.noticeText = null
      router.noticeError = null
      router.noticeFailedAt = null
      return null
    })
    return view(sessionId)
  }

  /**
   * The right column's model. Pure: it reads the store and shapes the payload,
   * so opening, refreshing or streaming the panel can never change the role.
   */
  async function view(sessionId) {
    const record = await store.get(sessionId)
    const worker = store.findWorker(sessionId)
    const entered = record.entered === true
    return {
      ...record,
      entered,
      plan: trimPlanForView(record.plan),
      role: worker ? 'worker' : entered ? 'router' : 'idle',
      workerTask: worker ? { routerSessionId: worker.routerId, taskId: worker.taskId } : null,
      noticePending: record.noticePending === true,
      noticeError: typeof record.noticeError === 'string' ? record.noticeError : null,
      noticeFailedAt: Number.isFinite(record.noticeFailedAt) ? record.noticeFailedAt : null,
      noticeRevision: Number.isFinite(record.noticeRevision) ? record.noticeRevision : 0,
      history: Array.isArray(record.history) ? record.history.map(compactHistory) : [],
    }
  }

  /**
   * One completed run, complete, for an explicit read of its reports.
   *
   * `historyId` is the entry's `hid` (id::version::run::completedAt). A bare plan
   * id is still accepted for older callers, but then only when it names exactly
   * one entry — an ambiguous plan id must never silently resolve to another run.
   */
  async function historyEntryOf(sessionId, historyId) {
    const record = await store.get(sessionId)
    const history = Array.isArray(record.history) ? record.history.filter(Boolean) : []
    const wanted = String(historyId ?? '')
    if (!wanted) throw error('invalid-request', 'historyId 必填')
    const exact = history.filter(item => historyKey(item) === wanted)
    if (exact.length === 1) return fullHistory(exact[0])
    if (exact.length === 0) {
      const byPlan = history.filter(item => String(item.id ?? '') === wanted)
      if (byPlan.length === 1) return fullHistory(byPlan[0])
      if (byPlan.length > 1) {
        throw error('ambiguous-history', '这个计划有多次运行，请用该轮的复合 id（id::v版本::r轮次::完成时间）读取')
      }
      throw error('unknown-history', '没有这条历史记录')
    }
    throw error('ambiguous-history', '这条历史身份不唯一，请刷新后重试')
  }

  /** Model-facing projection: no history, and one report per task unless a task is named. */
  async function agentView(sessionId, taskId = null) {
    const data = await view(sessionId)
    data.history = []
    if (data.plan) {
      data.plan.tasks = data.plan.tasks
        .filter(task => !taskId || task.id === taskId)
        .map(task => ({
          ...task,
          reports: taskId ? task.reports : task.reports.slice(-1),
          followups: task.followups.slice(-10),
          // Slot state is the Router's map of what is done inside a task; keep the
          // tail of each update log so the projection stays bounded.
          steps: Array.isArray(task.steps)
            ? task.steps.map(step => ({
              ...step,
              updates: (Array.isArray(step.updates) ? step.updates : []).slice(-5),
            }))
            : task.steps,
        }))
    }
    return data
  }

  function isEntered(sessionId) {
    return store.enteredOf(sessionId)
  }

  function assertEntered(sessionId) {
    if (!store.enteredOf(sessionId)) {
      throw error('not-entered', '当前 Session 尚未进入夜间巡航（Router 模式）；请由用户输入 /nightwatch 进入')
    }
  }

  /**
   * The same check inside a mutation's transaction.
   *
   * Every Router-side write goes through `store.mutate`, which serializes on one
   * queue: re-checking here is what makes `exit` and `dispatch` order-safe —
   * whichever lands first, the other sees the committed state and refuses.
   */
  function requireEnteredRouter(router) {
    if (router?.entered !== true) {
      throw error('not-entered', '当前 Session 不在夜间巡航模式；写入被拒绝（请用户输入 /nightwatch 重新进入）')
    }
  }

  /**
   * Enter Router mode. Explicit and durable; callers are the /nightwatch
   * command and the panel's own 进入巡航 button. Nothing here starts a task.
   */
  async function enter(sessionId) {
    const id = text(sessionId, 'sessionId', { max: 200 })
    await store.mutate(id, router => {
      if (router.entered === true) return null
      router.entered = true
      router.enteredAt = Date.now()
      if (typeof router.phase !== 'string' || router.phase === '') router.phase = 'discussion'
      return null
    })
    return view(id)
  }

  /**
   * Leave Router mode. Refused while work is in flight or awaiting acceptance,
   * because leaving would strand a running Worker (or an unverified report) with
   * no Router to accept it. The check and the write share one transaction, so a
   * concurrent `dispatch` cannot slip in between them.
   *
   * Plans, tasks, reports, history and the schedule are kept untouched.
   */
  async function exit(sessionId) {
    const id = text(sessionId, 'sessionId', { max: 200 })
    if (!store.hasState(id) || !store.enteredOf(id)) return view(id)
    await store.mutate(id, router => {
      if (router.entered !== true) return null
      const active = activeTasks(router)
      if (active.length > 0) {
        const names = active.slice(0, 3).map(task => `「${task.title}」`).join('、')
        throw error('plan-active', `仍有 ${active.length} 项任务执行中或等待验收（${names}${active.length > 3 ? ' 等' : ''}）；请先停止执行（会一并取消待验收任务并保留报告），再退出夜间巡航`)
      }
      router.entered = false
      router.enteredAt = null
      return null
    })
    return view(id)
  }

  /**
   * Deliver the user's requirement as a real user message in the Session's own
   * conversation. The left Chat stays the only discussion surface; the Router
   * answers there under the Router prompt.
   */
  async function deliver(sessionId, message) {
    const value = text(message, 'message', { max: 50_000 })
    await promptRouter(sessionId, value)
  }

  async function savePlan(routerId, input) {
    assertEntered(routerId)
    if (store.findWorker(routerId)) throw error('worker-not-allowed', 'Worker 不能修改 Router 计划')
    const requirement = text(input.requirement, 'requirement', { max: 50_000 })
    const summary = text(input.summary, 'summary', { max: 10_000 })
    const tasks = validateTasks(input.tasks)
    const templates = await resolvePlanTemplates(templateStore, input.templates)
    await store.mutate(routerId, router => {
      requireEnteredRouter(router)
      if (activeTasks(router).length > 0) {
        throw error('plan-active', '仍有任务正在执行或等待验收；请先停止或完成当前计划')
      }
      const previous = router.plan
      const version = (previous?.version ?? 0) + 1
      router.requirement = requirement
      router.plan = {
        id: previous?.id ?? randomUUID(),
        version,
        summary,
        /** Internal prompt templates this version cited, with the name at save time. */
        templates,
        status: 'draft',
        tasks,
        createdAt: Date.now(),
        confirmedAt: null,
        runStartedAt: null,
      }
      // Saving a plan always lands the record on the review step.
      router.phase = 'plan-review'
      router.finalReport = null
      return null
    })
    return view(routerId)
  }

  async function confirm(sessionId, planId, version) {
    assertEntered(sessionId)
    await store.mutate(sessionId, router => {
      requireEnteredRouter(router)
      const plan = router.plan
      if (!plan || plan.id !== planId || plan.version !== Number(version)) {
        throw error('stale-plan', '计划已更新，请刷新后确认最新版本')
      }
      if (plan.status !== 'draft') throw error('invalid-state', '只有草稿计划可以确认')
      plan.status = 'confirmed'
      plan.confirmedAt = Date.now()
      router.phase = 'ready'
      return null
    })
    return view(sessionId)
  }

  async function begin(sessionId) {
    assertEntered(sessionId)
    await store.mutate(sessionId, router => {
      requireEnteredRouter(router)
      const plan = router.plan
      if (!plan || !['confirmed', 'completed'].includes(plan.status)) {
        throw error('invalid-state', '请先由用户确认当前计划')
      }
      if (plan.status === 'completed') {
        // A new run starts the same confirmed definition over: task reports and
        // every slot's progress are cleared, the definition (goal, deliverables,
        // dependencies, slots) is kept verbatim.
        plan.tasks = plan.tasks.map(resetTaskProgress)
        plan.status = 'confirmed'
        plan.runStartedAt = null
        router.finalReport = null
      }
      if (!plan.runStartedAt) router.run = (router.run ?? 0) + 1
      plan.runStartedAt = Date.now()
      router.phase = 'running'
      return null
    })
    return view(sessionId)
  }

  async function start(sessionId) {
    assertEntered(sessionId)
    const current = await begin(sessionId)
    await promptRouter(
      sessionId,
      `[Nightwatch] 用户已启动已确认计划 v${current.plan.version} 的第 ${current.run} 轮执行。请用 nightwatch_status 读取任务，并立即用 nightwatch_dispatch 下发所有依赖已满足的任务。独立任务应在同一轮并行下发；不要亲自执行 Worker 的具体工作。`,
    )
    return view(sessionId)
  }

  async function scheduleDaily(sessionId, value) {
    assertEntered(sessionId)
    const timeOfDay = text(value, 'time', { max: 5 })
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(timeOfDay)) throw error('invalid-request', '定时时间必须为 HH:mm')
    const current = await view(sessionId)
    if (!current.plan || !['confirmed', 'completed'].includes(current.plan.status)) {
      throw error('invalid-state', '请先确认需要夜间执行的计划')
    }
    const scheduler = host('schedule')
    if (!scheduler) throw error('session-unavailable', '宿主没有 DSH Schedule 服务')
    // Narrow the window before the external call: the durable re-check happens
    // again on write-back below.
    assertEntered(sessionId)
    const prompt = '[Nightwatch 定时触发] 请先用 nightwatch_status 读取当前计划。若有已确认计划，调用 nightwatch_begin（若已在执行则无重复副作用），再用 nightwatch_dispatch 并行下发所有依赖已满足的任务。若没有已确认计划，只说明情况，不自行创建或确认计划。若要退出巡航，请让用户输入 /nightwatch off。'
    const timing = { kind: 'daily', daily: { time: timeOfDay, time_zone: 'Asia/Shanghai' } }
    const target = { kind: 'session', sessionId }
    let record
    if (current.schedule?.id) {
      record = await scheduler.edit({
        id: current.schedule.id,
        action: 'update',
        patch: { timing, prompt, target, active: true },
      }, sessionId, new AbortController().signal)
    } else {
      record = await scheduler.create({
        title: `夜间巡航 · ${current.plan.summary.slice(0, 80)}`,
        prompt,
        timing,
        target,
      }, sessionId, new AbortController().signal)
    }
    if (record?.code) throw error('internal', `DSH Schedule 操作失败：${record.code}`)
    if (!record?.id || record.status !== 'active' || record.target?.sessionId !== sessionId) {
      throw error('internal', 'DSH Schedule 未确认活动任务及目标 Session')
    }
    // The external Schedule call cannot live inside the store's write lock, so
    // two things can go wrong afterwards and both must be compensated: the mode
    // can change (a concurrent exit), and the state write itself can fail. In
    // either case an active job would exist with no record of it here.
    const updatedExisting = Boolean(current.schedule?.id)
    let leftMode = false
    let writeError = null
    try {
      await store.mutate(sessionId, router => {
        if (router.entered !== true) {
          leftMode = true
          return null
        }
        router.schedule = { id: record.id, time: timeOfDay, timeZone: 'Asia/Shanghai' }
        return null
      })
    } catch (cause) {
      writeError = cause
    }
    if (leftMode || writeError) {
      const compensation = await deactivateSchedule(scheduler, record.id, sessionId)
      const target = updatedExisting
        ? `已更新的既有定时 ${record.id}`
        : `本次创建的定时 ${record.id}`
      const reason = leftMode
        ? '创建/更新定时期间已退出夜间巡航'
        : `定时已生效但巡航状态写盘失败（${String(writeError?.message ?? writeError)}）`
      const code = leftMode ? 'not-entered' : 'internal'
      if (compensation.ok) {
        throw error(code, `${reason}；已停用${target}，未写入巡航记录。注意：停用只关闭该定时，不会恢复它原来的时间或提示词`)
      }
      throw error(code, `${reason}；停用${target}失败或无法确认（${compensation.detail}）。请立即到 DSH 定时列表手动关闭 ${record.id}`)
    }
    return view(sessionId)
  }

  /**
   * Deactivate one Schedule and verify the Host actually reports it inactive.
   *
   * A thrown call or a returned `code` is a failure; so is a record that still
   * reports itself active. "The call did not throw" is not evidence enough to
   * tell the user their nightly job is off.
   * @param scheduler - the host Schedule service.
   * @param id - the Schedule to deactivate.
   * @param sessionId - the Router Session the Schedule targets.
   * @returns whether deactivation is verified, with a short reason when not.
   */
  async function deactivateSchedule(scheduler, id, sessionId) {
    let result
    try {
      result = await scheduler.edit({
        id,
        action: 'update',
        patch: { active: false },
      }, sessionId, new AbortController().signal)
    } catch (cause) {
      return { ok: false, detail: `停用调用失败：${cause?.message ?? cause}` }
    }
    if (!result || typeof result !== 'object') return { ok: false, detail: '停用调用没有返回结果' }
    if (result.code) return { ok: false, detail: `停用返回错误 ${String(result.code)}` }
    if (result.id !== undefined && result.id !== id) return { ok: false, detail: `停用返回了别的定时 ${String(result.id)}` }
    if (result.status === 'active' || result.active === true) return { ok: false, detail: '停用后仍报告为活动状态' }
    if (result.status === undefined && result.active === undefined) {
      return { ok: false, detail: '停用结果未说明活动状态' }
    }
    return { ok: true, detail: 'verified' }
  }

  /**
   * The dispatch prompt: the task definition plus the slot list the Worker has
   * to report against, and the prompt templates the Router wrote the plan with
   * (as ids the Worker may read; nothing executes them).
   */
  function taskContext(router, task) {
    const dependencies = task.dependsOn.map(id => {
      const dependency = router.plan.tasks.find(item => item.id === id)
      const latest = dependency?.reports?.at(-1)
      return `依赖 ${id}：${dependency?.status ?? 'unknown'}${latest ? `\n${latest.summary}\n${latest.details}` : ''}`
    }).join('\n\n')
    const steps = taskSteps(task)
    const stepLines = steps.map(step => {
      const stepDeps = step.dependsOn.length > 0 ? `（依赖 ${step.dependsOn.join('、')}）` : ''
      return `- ${step.id} · ${step.title}${stepDeps}${step.detail ? `\n  ${step.detail}` : ''}`
    }).join('\n')
    const templates = planTemplates(router.plan)
    const templateLines = templates.map(item => {
      if (item?.templateId) {
        return `- ${item.name ?? item.templateId}（templateId: ${item.templateId}；需要时用 nightwatch_template_read 按 id 读取正文）`
      }
      // A 0.3.0 citation pointed at an external memory. A Worker is told it is
      // legacy text only: nothing here resolves or fetches it.
      const legacy = [item?.memoryName, item?.path].filter(Boolean).join(' · ')
      return `- ${item?.name ?? '未命名模板'}（旧版外部引用${legacy ? `：${legacy}` : ''}；仅作历史展示，不解析）`
    }).join('\n')
    return [
      '你是 Nightwatch 的 Worker，独立负责一个验证任务。',
      `Router Session: ${router.sessionId}`,
      `计划: v${router.plan.version} — ${router.plan.summary}`,
      `原始需求:\n${router.requirement}`,
      templates.length > 0
        ? `计划引用的提示词模板（插件内部 Markdown 提示词，供你按需读取；不是可执行模板，框架不解释也不执行它）:\n${templateLines}`
        : '',
      `任务 ID: ${task.id}`,
      `任务标题: ${task.title}`,
      `任务目标:\n${task.goal}`,
      `必须交付:\n${task.deliverables.map((item, index) => `${index + 1}. ${item}`).join('\n')}`,
      dependencies ? `依赖任务结果:\n${dependencies}` : '',
      steps.length > 0 ? `本次任务的子步骤（槽位）:\n${stepLines}` : '',
      steps.length > 0
        ? '请用 nightwatch_report 的 stepUpdates 汇报子步骤进度：stepUpdates: [{ stepId, status, summary }]。status 取 pending / running / completed / blocked / failed / skipped / cancelled。completed 只表示这个子步骤执行完成，不等于测试通过，也不等于 Router 验收；用户门控或本轮不需要的子步骤用 skipped 或保留 pending，并在 summary 里说明原因。'
        : '',
      '你可以自主决定具体步骤、工具和命令，并遵循当前工作环境、权限和你自己可用的工具。不要向用户直接提问或汇报。',
      '请通过 nightwatch_report 提交进度和最终结果。最终报告使用 kind=ready；无法继续用 blocked；明确失败用 failed。summary 是结论摘要，details 放完整结果与证据，artifacts 引用大文件。提交后再用简短最终回答结束本次执行。',
    ].filter(Boolean).join('\n\n')
  }

  async function dispatch(routerId, taskId, parent, signal) {
    assertEntered(routerId)
    if (!parent) throw error('invalid-request', '下发工具需要调用方 Agent')
    const subagents = host('subagents')
    if (typeof subagents?.startActivation !== 'function') throw error('session-unavailable', '宿主没有 Subagent spawn 服务')
    const childId = `nightwatch-${randomUUID()}`
    // Preflight and reservation use the same persisted revision. In particular,
    // a stale confirmed snapshot cannot launch a task after the plan changed.
    const prepared = await store.mutate(routerId, router => {
      requireEnteredRouter(router)
      const plan = router.plan
      if (!plan || plan.status !== 'confirmed') throw error('invalid-state', '计划尚未由用户确认')
      if (router.phase !== 'running' || !plan.runStartedAt) {
        throw error('invalid-state', '本轮尚未通过 nightwatch_begin 开始')
      }
      const task = plan.tasks.find(item => item.id === taskId)
      if (!task) throw error('unknown-task', `没有任务 ${taskId}`)
      if (task.status !== 'ready') throw error('invalid-state', `任务 ${taskId} 当前状态为 ${task.status}，不能重复下发`)
      for (const dependency of task.dependsOn) {
        const required = plan.tasks.find(item => item.id === dependency)
        if (required?.status !== 'accepted') throw error('dependency-not-ready', `任务 ${taskId} 等待依赖 ${dependency} 验收`)
      }
      const digest = createHash('sha256').update(`${plan.id}:${plan.version}:${router.run}:${taskId}`).digest('hex').slice(0, 10)
      const safeName = `nw-${task.id.slice(0, 16)}-${digest}`
      const prompt = taskContext(router, task)
      task.status = 'running'
      task.workerName = safeName
      task.workerSessionId = childId
      task.error = null
      task.updatedAt = Date.now()
      return { name: safeName, title: task.title, prompt }
    })
    let started
    try {
      started = await subagents.startActivation({
        provider: 'spawn',
        label: prepared.title,
        name: prepared.name,
        childId,
        prompt: [{ type: 'text', text: prepared.prompt }],
        parent,
        signal,
        delivery: 'caller',
      })
    } catch (cause) {
      await store.mutate(routerId, router => {
        const target = router.plan?.tasks.find(item => item.id === taskId && item.workerSessionId === childId)
        if (!target || target.status !== 'running') return null
        target.status = 'ready'
        target.workerName = null
        target.workerSessionId = null
        target.error = String(cause?.message ?? cause)
        target.updatedAt = Date.now()
        return null
      })
      throw cause
    }
    // Attach settlement handlers before any further disk await: a rejected or
    // already-settled Activation result must never become an unhandled rejection.
    void started.result.then(async result => {
      if (disposed) return
      try {
        await settleWorker(routerId, taskId, started.childId, result)
      } catch (cause) {
        logger?.warn?.(`dsh-nightwatch: 回收 ${started.name} 结果失败：${cause?.stack ?? cause}`)
      }
    }).catch(async cause => {
      if (disposed) return
      logger?.warn?.(`dsh-nightwatch: Subagent 结果 Promise 失败：${cause?.message ?? cause}`)
      try {
        await settleWorker(routerId, taskId, started.childId, {
          output: [],
          stopReason: 'error',
          diagnostic: `Subagent 结果回收失败：${cause?.message ?? cause}`,
        })
      } catch (error) {
        logger?.warn?.(`dsh-nightwatch: 失败结果落库失败：${error?.stack ?? error}`)
      }
    })
    // A `stop` can commit between the reservation above and this activation
    // returning: the task is already `cancelled` while the Worker now exists and
    // is running. Never leave that Worker alive and never report it as started.
    const afterStart = store.peek(routerId)?.plan?.tasks
      ?.find(item => item.id === taskId && item.workerSessionId === started.childId)
    if (afterStart && afterStart.status !== 'running') {
      const interrupted = interruptWorker(subagents, started.childId)
      await store.mutate(routerId, router => {
        const target = router.plan?.tasks.find(item => item.id === taskId && item.workerSessionId === started.childId)
        if (!target || target.status !== 'cancelled') return null
        target.error = interrupted
          ? '用户停止执行；Worker 在启动返回后被立即中断'
          : '用户停止执行；Worker 中断请求失败，请检查该 Worker 会话'
        target.updatedAt = Date.now()
        return null
      })
      logger?.warn?.(`dsh-nightwatch: 任务 ${taskId} 在启动期间被停止，已${interrupted ? '' : '未能'}中断 ${started.name}`)
      return {
        name: started.name,
        sessionId: started.childId,
        taskId,
        stopped: true,
        interrupted,
      }
    }
    await store.mutate(routerId, router => {
      const target = router.plan?.tasks.find(item => item.id === taskId && item.workerSessionId === childId)
      if (!target) return null
      target.workerName = started.name
      return null
    })
    return { name: started.name, sessionId: started.childId, taskId, stopped: false }
  }

  async function settleWorker(routerId, taskId, workerSessionId, result) {
    const output = blocksText(result?.output)
    const outcome = result?.stopReason ?? 'completed'
    let shouldNotify = false
    await store.mutate(routerId, router => {
      const task = router.plan?.tasks.find(item => item.id === taskId && item.workerSessionId === workerSessionId)
      if (!task || ['cancelled', 'accepted'].includes(task.status)) return null
      if (task.reports.some(report => report.kind !== 'progress')) {
        if (result?.diagnostic) task.error = String(result.diagnostic)
        return null
      }
      const kind = outcome === 'completed' ? 'completed' : 'failed'
      task.reports.push({
        id: randomUUID(),
        version: task.reports.length + 1,
        kind,
        summary: clip(output || `Subagent 以 ${outcome} 结束`, 12_000),
        details: clip(output || result?.diagnostic || '', 120_000),
        artifacts: [],
        issues: result?.diagnostic ? [String(result.diagnostic)] : [],
        at: Date.now(),
      })
      task.status = outcome === 'completed' ? 'reported' : 'failed'
      task.error = result?.diagnostic ? String(result.diagnostic) : null
      task.updatedAt = Date.now()
      shouldNotify = true
      return null
    })
    if (shouldNotify) {
      await notifyRouter(routerId, `[Nightwatch] 任务 ${taskId} 的 Subagent 已结束。请用 nightwatch_status 读取结果，按已确认计划验收；需要补充时用 nightwatch_followup 继续原 Worker，不要亲自补做。`)
    }
  }

  async function report(workerSessionId, input) {
    const owned = store.findWorker(workerSessionId)
    if (!owned) throw error('worker-not-registered', '当前 Session 不是已登记的 Nightwatch Worker')
    const kind = text(input.kind, 'kind', { max: 20 })
    if (!REPORT_KINDS.has(kind)) throw error('invalid-request', `不支持的报告类型 ${kind}`)
    const summary = clip(text(input.summary, 'summary', { max: 12_000 }), 12_000)
    const details = clip(input.details, 120_000)
    const artifacts = Array.isArray(input.artifacts) ? input.artifacts.slice(0, 50).map(item => ({
      label: clip(item?.label ?? 'artifact', 500),
      target: clip(item?.target, 4_000),
    })) : []
    const issues = Array.isArray(input.issues) ? input.issues.slice(0, 50).map(item => clip(item, 4_000)) : []
    await store.mutate(owned.routerId, router => {
      if (router.plan?.status === 'completed') throw error('invalid-state', '本轮已汇总结束，迟到报告不会改写已验收结果')
      const task = router.plan?.tasks.find(item => item.id === owned.taskId && item.workerSessionId === workerSessionId)
      if (!task) throw error('unknown-task', 'Worker 与任务的绑定已失效')
      if (['accepted', 'cancelled'].includes(task.status)) {
        throw error('invalid-state', `任务当前为 ${task.status}，迟到报告不会改变已关闭状态`)
      }
      // Validate the whole slot batch before appending anything: an unknown step
      // id or an illegal status must leave neither a report nor a half-applied
      // update set behind.
      const stepUpdates = prepareStepUpdates(task, input.stepUpdates)
      const at = Date.now()
      const report = {
        id: randomUUID(),
        version: task.reports.length + 1,
        kind,
        summary,
        details,
        artifacts,
        issues,
        at,
      }
      task.reports.push(report)
      // Slots only ever move through a report, so each update names the report
      // (and therefore that report's artifacts and issues) it came from.
      if (stepUpdates.length > 0) applyStepUpdates(task, stepUpdates, report.id, at)
      if (kind !== 'progress') {
        task.status = kind === 'ready' ? 'reported' : kind
        task.acceptanceNotes = null
      }
      task.updatedAt = at
      return null
    })
    if (kind !== 'progress') {
      await notifyRouter(owned.routerId, `[Nightwatch] 任务 ${owned.taskId} 提交了 ${kind} 结果。请用 nightwatch_status 读取完整报告并验收；若有缺漏，用 nightwatch_followup 向原 Worker 补充要求。`)
    }
    return view(owned.routerId)
  }

  async function followup(routerId, taskId, value, parent, signal) {
    assertEntered(routerId)
    const input = text(value, 'message', { max: 50_000 })
    if (!parent) throw error('invalid-request', '追问工具需要调用方 Agent')
    const subagents = host('subagents')
    if (typeof subagents?.sendMessage !== 'function') throw error('session-unavailable', '宿主没有 Subagent 消息服务')
    const prepared = await store.mutate(routerId, router => {
      requireEnteredRouter(router)
      const target = router.plan?.tasks.find(item => item.id === taskId)
      if (!target?.workerSessionId) throw error('invalid-state', '任务尚未绑定 Worker')
      if (router.plan?.status !== 'confirmed') throw error('invalid-state', '已结束计划不能继续追问')
      if (['accepted', 'cancelled'].includes(target.status)) {
        throw error('invalid-state', `任务当前为 ${target.status}；新工作请创建新任务`)
      }
      const followupId = randomUUID()
      const previousStatus = target.status
      const reportCount = target.reports.length
      const workerSessionId = target.workerSessionId
      target.status = 'running'
      target.followups.push({ id: followupId, text: input, at: Date.now() })
      target.acceptanceNotes = null
      target.updatedAt = Date.now()
      router.phase = 'running'
      return { followupId, previousStatus, reportCount, workerSessionId }
    })
    try {
      await subagents.sendMessage(parent, prepared.workerSessionId, [{
        type: 'text',
        text: `[Nightwatch Router 补充要求]\n${input}\n\n请继续当前任务，并通过 nightwatch_report 提交新的结果版本。`,
      }], { signal })
    } catch (cause) {
      await store.mutate(routerId, router => {
        const target = router.plan?.tasks.find(item => item.id === taskId && item.workerSessionId === prepared.workerSessionId)
        if (!target || target.reports.length !== prepared.reportCount) return null
        target.followups = target.followups.filter(item => item.id !== prepared.followupId)
        if (target.status === 'running') target.status = prepared.previousStatus
        target.error = `补充要求发送失败：${cause?.message ?? cause}`
        target.updatedAt = Date.now()
        return null
      })
      throw cause
    }
    // Same window as dispatch: a `stop` can cancel this task while the message is
    // being delivered. The message may already be in the Worker's inbox, so the
    // Worker is interrupted explicitly instead of silently continuing.
    const afterSend = store.peek(routerId)?.plan?.tasks
      ?.find(item => item.id === taskId && item.workerSessionId === prepared.workerSessionId)
    if (afterSend && afterSend.status === 'cancelled') {
      const interrupted = interruptWorker(subagents, prepared.workerSessionId)
      await store.mutate(routerId, router => {
        const target = router.plan?.tasks.find(item => item.id === taskId && item.workerSessionId === prepared.workerSessionId)
        if (!target || target.status !== 'cancelled') return null
        target.error = interrupted
          ? '用户停止执行；追问送达后该 Worker 已被立即中断'
          : '用户停止执行；追问已送达，但中断请求未能发出，请检查该 Worker 会话'
        target.updatedAt = Date.now()
        return null
      })
      logger?.warn?.(`dsh-nightwatch: 任务 ${taskId} 的追问送达时任务已被停止，已${interrupted ? '' : '未能'}中断 ${prepared.workerSessionId}`)
      const data = await view(routerId)
      return { ...data, followupScope: { taskId, workerSessionId: prepared.workerSessionId, stopped: true, interrupted } }
    }
    return view(routerId)
  }

  async function accept(routerId, taskId, notes) {
    assertEntered(routerId)
    const comment = text(notes, 'notes', { optional: true, max: 20_000 })
    await store.mutate(routerId, router => {
      requireEnteredRouter(router)
      const task = router.plan?.tasks.find(item => item.id === taskId)
      if (!task) throw error('unknown-task', `没有任务 ${taskId}`)
      if (!task.reports.length || !['reported', 'blocked', 'failed'].includes(task.status)) {
        throw error('invalid-state', '任务尚未提交可验收结果')
      }
      task.status = 'accepted'
      task.acceptanceNotes = comment
      task.updatedAt = Date.now()
      const allAccepted = router.plan.tasks.every(item => item.status === 'accepted')
      router.phase = allAccepted ? 'acceptance' : 'running'
      return allAccepted
    })
    const current = await view(routerId)
    if (current.plan.tasks.every(item => item.status === 'accepted')) {
      await notifyRouter(routerId, '[Nightwatch] 所有任务均已完成结果验收。请核对实际覆盖范围与未解决事项，使用 nightwatch_finish 保存最终汇总报告。')
    }
    return current
  }

  async function finish(routerId, reportText) {
    assertEntered(routerId)
    const finalReport = text(reportText, 'report', { max: 200_000 })
    await store.mutate(routerId, router => {
      requireEnteredRouter(router)
      if (!router.plan || router.plan.status !== 'confirmed') throw error('invalid-state', '当前没有已确认计划')
      if (!router.plan.tasks.length || !router.plan.tasks.every(task => task.status === 'accepted')) {
        throw error('invalid-state', '仍有任务未验收，不能汇总交付')
      }
      router.finalReport = finalReport
      router.plan.status = 'completed'
      router.phase = 'completed'
      router.history.push(historyEntry(router))
      return null
    })
    return view(routerId)
  }

  /**
   * Stop the run. Deliberately available in every mode (it is the safety valve),
   * and deliberately the way out of a run: it cancels BOTH executing tasks and
   * tasks waiting for acceptance, because `off` refuses to leave while a report
   * is unverified. Report bodies, evidence, follow-ups and acceptance notes are
   * kept — only the task status closes.
   *
   * Order matters. The cancellation set is decided inside the transaction (that
   * is the only place the state is authoritative), then every Worker bound to it
   * is interrupted, then a second pass catches anything that became cancelled
   * while the first pass was running. A Worker that a concurrent `dispatch` binds
   * after the transaction is interrupted by that dispatch itself as soon as its
   * activation returns, and a Worker whose interrupt could not be sent is marked
   * as such instead of being reported as stopped.
   *
   * @returns the view, plus `stopScope` describing exactly what was requested.
   */
  async function stop(sessionId) {
    const subagents = host('subagents')
    const cancelled = []
    if (store.hasState(sessionId)) {
      await store.mutate(sessionId, router => {
        for (const task of router.plan?.tasks ?? []) {
          if (task.status === 'running') {
            task.status = 'cancelled'
            task.error = '用户停止执行'
            task.updatedAt = Date.now()
            cancelled.push({ taskId: task.id, workerSessionId: task.workerSessionId ?? null })
          } else if (task.status === 'reported') {
            task.status = 'cancelled'
            task.error = '用户停止执行；待验收报告按原样保留，可在此任务详情里查看'
            task.updatedAt = Date.now()
            cancelled.push({ taskId: task.id, workerSessionId: task.workerSessionId ?? null })
          }
        }
        if (router.plan?.status === 'confirmed') router.phase = 'ready'
        return null
      })
    }
    try {
      host('sessionController')?.cancel?.({ sessionId })
    } catch {
      /* best-effort user cancellation */
    }
    const interrupted = new Set()
    const refused = new Set()
    const request = (workerSessionId) => {
      if (!workerSessionId || interrupted.has(workerSessionId) || refused.has(workerSessionId)) return
      if (interruptWorker(subagents, workerSessionId)) interrupted.add(workerSessionId)
      else refused.add(workerSessionId)
    }
    for (const item of cancelled) request(item.workerSessionId)
    // Second pass: the first interrupts are in flight, and a Worker bound in the
    // meantime must not survive a stop it never heard about.
    if (store.hasState(sessionId)) {
      for (const task of store.peek(sessionId)?.plan?.tasks ?? []) {
        if (task.status === 'cancelled' && task.workerSessionId) request(task.workerSessionId)
      }
    }
    if (refused.size > 0) {
      await store.mutate(sessionId, router => {
        for (const task of router.plan?.tasks ?? []) {
          if (task.status === 'cancelled' && task.workerSessionId && refused.has(task.workerSessionId)) {
            task.error = '用户停止执行；中断请求未能发出，请检查该 Worker 会话是否仍在运行'
            task.updatedAt = Date.now()
          }
        }
        return null
      }).catch(cause => logger?.warn?.(`dsh-nightwatch: 记录中断失败范围失败：${cause?.message ?? cause}`))
    }
    const data = await view(sessionId)
    return {
      ...data,
      // Only meaningful on this response: what the stop actually reached.
      stopScope: {
        cancelledTasks: cancelled.map(item => item.taskId),
        workersInterrupted: [...interrupted],
        workersNotInterrupted: [...refused],
      },
    }
  }

  async function fresh(sessionId) {
    assertEntered(sessionId)
    await store.mutate(sessionId, router => {
      requireEnteredRouter(router)
      if (activeTasks(router).length > 0) {
        throw error('plan-active', '请先停止当前执行')
      }
      router.phase = 'discussion'
      router.requirement = ''
      router.plan = null
      router.finalReport = null
      return null
    })
    return view(sessionId)
  }

  /**
   * Host-restart check: a Worker that was mid-flight when this Host started is
   * announced to its Router exactly once, at apply, and only while that Session
   * is still in Router mode.
   *
   * The result says what actually happened: a failed announcement leaves the
   * durable notice markers set, so it stays visible in the panel and can be
   * retried — recovery never reports success it did not have.
   * @returns the sessions announced, and the ones whose Router could not be woken.
   */
  async function recover() {
    const targets = [...interrupted]
    interrupted.clear()
    const announced = []
    const failed = []
    for (const sessionId of targets) {
      if (disposed) return { announced, failed }
      if (!store.enteredOf(sessionId)) continue
      const ok = await notifyRouter(sessionId, '[Nightwatch 恢复] Host 重启前仍有 running 任务。请先用 nightwatch_status 核对，不要重复 dispatch。可通过 nightwatch_followup 要求原 Worker 只读核查当前状态并提交结果；只有确认任务从未启动时才重新规划。')
      if (ok) announced.push(sessionId)
      else failed.push(sessionId)
    }
    return { announced, failed }
  }

  return {
    view,
    agentView,
    enter,
    exit,
    deliver,
    isEntered,
    retryNotice,
    historyEntryOf,
    savePlan,
    confirm,
    begin,
    start,
    scheduleDaily,
    dispatch,
    report,
    followup,
    accept,
    finish,
    stop,
    fresh,
    recover,
    workerFor: sessionId => store.findWorker(sessionId),
    close() {
      disposed = true
    },
  }
}
