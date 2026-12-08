export const STAGES = [
  { id: 'discuss', label: '讨论' },
  { id: 'review', label: '确认' },
  { id: 'running', label: '执行' },
  { id: 'accepting', label: '验收' },
  { id: 'done', label: '完成' },
]

/** Where each stage sits on the five-step bar (the plan being written is still 讨论; `ready` waits before 执行). */
export const STAGE_INDEX = { discuss: 0, writing: 0, review: 1, ready: 2, running: 2, accepting: 3, done: 4, stopped: 4 }

export const RESULT_LABEL = { done: '完成', blocked: '阻塞', failed: '失败' }

export const STEP_LABEL = {
  pending: '未开始',
  running: '进行中',
  done: '完成',
  blocked: '阻塞',
  failed: '失败',
  skipped: '跳过',
}

export const RUN_LABEL = { running: '进行中', finished: '已完成', stopped: '已停止' }

/**
 * One label + tone for a task, combining its status with the outcome of its
 * latest result (a failed result stays visible after acceptance).
 */
export function taskBadge(task) {
  const bad = task.outcome === 'failed' || task.outcome === 'blocked'
  const outcome = bad ? RESULT_LABEL[task.outcome] : ''
  switch (task.status) {
    case 'pending': return { label: '未开始', tone: 'muted' }
    case 'running': return { label: task.results?.length ? '补充中' : '执行中', tone: 'brand' }
    case 'review': return { label: bad ? `${outcome} · 待验收` : '待验收', tone: bad ? 'error' : 'warn' }
    case 'accepted': return { label: bad ? `${outcome} · 已验收` : '已验收', tone: bad ? 'error' : 'success' }
    case 'skipped': return { label: '已跳过', tone: 'muted' }
    case 'cancelled': return { label: '已取消', tone: 'muted' }
    default: return null
  }
}

/** Tone of one segment in the run progress bar. */
export function taskTone(task) {
  if (task.outcome === 'failed' || task.outcome === 'blocked') return 'error'
  return { pending: 'muted', running: 'brand', review: 'warn', accepted: 'success', skipped: 'muted', cancelled: 'muted' }[task.status] ?? 'muted'
}

export const GOAL_LABEL = { pass: '通过', warn: '警告', fail: '失败', untested: '未测' }

/** Tone of a goal result's verdict. */
export function goalTone(status) {
  return { pass: 'success', warn: 'warn', fail: 'error', untested: 'muted' }[status] ?? 'muted'
}
