import { fail, finishWriting, saveTask } from './model.js'
import { machineTokens } from './machine-resources.js'
import { checkNightTask } from './nightly.js'

const invalid = message => { throw fail('invalid-request', message) }

function snapshot(job) {
  if (typeof job?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,60}$/.test(job.id) ||
      typeof job.name !== 'string' || !job.name.trim() ||
      !['inputs', 'conditions', 'goals'].every(key => Array.isArray(job[key]) &&
        job[key].every(item => typeof item?.name === 'string' && item.name.trim()))) invalid('请提交任务关联的完整作业快照')
  return job
}

// Validate the submitted plan in its own id namespace, before the runner remaps ids.
// Resource authority comes exclusively from the enclosing order.
export function validatedTasks(tasks, { machines, machineCards, machineFeature }) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 64) invalid('请提交 1–64 项已经确认的完整任务，而不是作业或需求')
  const plan = { status: 'writing', tasks: [], notRun: [] }
  for (const original of tasks) {
    // schedule sets the machine even on a task without a job. saveTask itself
    // only accepts job inputs, so keep that assignment separate until parsed.
    if (original?.orderPool || original?.orderItem || original?.submitter) invalid('任务不能自带作业单授权或身份')
    const temporary = original?.job == null
    const inputs = original?.inputs
    if (temporary && (!inputs || typeof inputs[machineFeature] !== 'string' || Object.keys(inputs).length !== 1)) invalid(`临时任务需要排班并且只能填写「${machineFeature}」`)
    if (!temporary && !original.job) invalid('作业快照不能为空，临时任务不填写作业')
    const { task, kind } = saveTask(plan, temporary ? { ...original, inputs: {} } : original, snapshot)
    if (kind !== 'added') invalid(`重复的任务 id：${task.id}`)
    if (temporary) task.inputs = { [machineFeature]: inputs[machineFeature].trim() }
    if ((temporary || task.job?.inputs.some(item => item.name === machineFeature)) && !machineTokens(task.inputs[machineFeature]).length) invalid(`任务 ${task.id} 还未排班`)
    const problems = checkNightTask(task, { machines, machineCards, machineFeature })
    if (problems.length) invalid(problems.join('；'))
  }
  finishWriting(plan)
  return plan.tasks
}
