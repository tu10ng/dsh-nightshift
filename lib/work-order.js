import { fail, text } from './model.js'
import { parseScope } from './scope.js'

/** A row is an execution request, not a job definition. Never key rows by job id. */
export function parseWorkOrder(ledger, jobs = [], requirement = '', { machineFeature } = {}) {
  if (typeof requirement !== 'string') throw fail('invalid-request', '作业单要求应为文字')
  const note = text(requirement, '作业单要求', { optional: true, max: 10_000 })
  if (!Array.isArray(jobs) || jobs.length > 64) throw fail('invalid-request', '作业单应是最多 64 项的列表')
  if (!jobs.length && !note) throw fail('invalid-request', '请选择作业或填写这次的要求')
  const entries = jobs.map((entry, index) => {
    const label = `作业单第 ${index + 1} 项`
    if (typeof entry?.id !== 'string' || !entry.id.trim()) throw fail('invalid-request', `${label}缺少作业 id`)
    const job = ledger.job(entry.id.trim())
    if (!job || job.archivedAt || job.mergedInto) throw fail('unknown-job', `${label}的作业已归档、合并或不存在，请重新选择`)
    const given = entry.inputs ?? {}
    if (typeof given !== 'object' || Array.isArray(given)) throw fail('invalid-request', `${label}输入应为名称和值的映射`)
    const names = new Set(ledger.jobInputs(job).map(item => item.name))
    const inputs = Object.fromEntries(Object.entries(given).flatMap(([name, raw]) => {
      if (name === machineFeature) return [] // Nightly placement belongs to the Router.
      if (!names.has(name) || typeof raw !== 'string') throw fail('invalid-request', `${label}的输入「${name}」无效，请核对作业定义`)
      const value = text(raw, `${label}的${name}`, { optional: true, max: 300 })
      return value ? [[name, value]] : []
    }))
    return { id: job.id, name: job.name, inputs, scope: parseScope(entry.scope, job, `${label}「${job.name}」的范围`) }
  })
  return { jobs: entries, text: note }
}
