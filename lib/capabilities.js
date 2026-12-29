import { fail } from './model.js'

// Names are shared by the loader schema, the prompt and the tool registry.
const groups = {
  jobs: ['查询作业和目标；执行作业时配合 planning', 'jobs job_read'],
  definitions: ['维护作业、特性、目标、迁移和归档', 'jobs job_read job_save goal_save feature_save job_merge job_archive history'],
  gaps: ['仅用户要求补充作业时', 'job_gaps job_fill job_decline feature_save'],
  planning: ['通用任务计划、整单转夜航；给已完成的临时计划追加验证或场景', 'plan task_save task_remove plan_done schedule prepare_night'],
  execution: ['正式下发、调整、验收与汇总', 'begin dispatch extend pause accept skip finish task_save task_remove history worker_history schedule'],
  knowledge: ['维护知识、脚本、个人配置和服务器注意事项', 'knowledge_save knowledge_delete personal_save'],
  environment: ['维护团队自定义配置和采集脚本、服务器连线、预览环境规则', 'custom_list custom_read custom_save server_links server_rule_draft server_rule_preview'],
  history: ['复盘、查团队修改记录、更正历史结果和报告；制定计划时不读详情', 'jobs job_read history worker_history result_edit changes'],
}
const core = 'capabilities knowledge knowledge_search knowledge_read status server_status server_claim server_release'
const names = text => text.split(' ').map(name => `nightshift_${name}`)
const base = names(core)
const tools = new Map(Object.entries(groups).map(([key, [, list]]) => [key, names(list)]))
const available = night => [...tools.keys()].filter(key => !night || key !== 'environment')
export const capabilityNames = available(false)
export const catalog = night => available(night).map(key => `${key}：${groups[key][0]}`).join('；')

// Temporary selection is a convenience, never authority or durable run state.
// A page may seed the first request. A real plan takes over from the seed.
export function createCapabilities(store, servers) {
  const selected = new Map()
  function load(id, keys) {
    const record = store.peek(id)
    if (!record?.entered || record.impactOnly || store.workerOf(id)) throw fail('invalid-state', '仅夜班 Router 可选择专项能力')
    const allowed = available(record.night)
    if (!Array.isArray(keys) || keys.some(key => !allowed.includes(key))) throw fail('invalid-request', `可选能力：${allowed.join('、')}`)
    if (keys.length) selected.set(id, new Set(keys))
    else selected.delete(id)
    return `下一步可用专项能力：${[...active(id)].join('、') || '无'}。工具和指导由宿主提供，原有授权和确认要求不变。`
  }
  function active(id) {
    const record = store.peek(id)
    if (!record?.entered || record.impactOnly || store.workerOf(id)) return new Set()
    const keys = new Set(selected.get(id))
    const status = record.plan?.status
    if (record.workOrder?.mode === 'submitted') return new Set()
    if (record.workOrder?.mode === 'submission') return new Set(['planning', 'jobs'])
    if (record.night) keys.delete('environment')
    else if (servers.environment?.pending(id)) keys.add('environment')
    if (['writing', 'written', 'confirmed'].includes(status) || (record.night && !status)) keys.add('planning')
    if (status === 'confirmed' || status === 'running') keys.add('execution')
    // Restore from current tasks, never from an archived plan.
    if (record.night && (keys.has('planning') || keys.has('execution'))) keys.add('jobs')
    if (['writing', 'written', 'confirmed', 'running'].includes(status) && record.plan.tasks.some(task => task.job)) keys.add('jobs')
    return keys
  }
  function visible(id, permitted) {
    const wanted = new Set(base)
    for (const key of active(id)) for (const name of tools.get(key)) wanted.add(name)
    // Keep registry order and the exact original definitions for DSH ToolStep.
    return new Map([...permitted].filter(([name]) => wanted.has(name)))
  }
  return { load, active, visible, clear: id => selected.delete(id) }
}
