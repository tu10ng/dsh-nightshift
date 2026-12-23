import { AsyncLocalStorage } from 'node:async_hooks'
import { fail } from './model.js'

// DSH can run several Routers and their Workers concurrently. Only knowledge
// reads in a running plan are pinned; the page and new plans see live data.
export async function createTeamRuntime({ client, ledger, knowledge, store, service, nightly, logger }) {
  const scope = new AsyncLocalStorage()
  const runs = new Map()
  function running(id) {
    const owner = store.workerOf(id)?.sessionId ?? id
    const plan = store.peek(owner)?.plan
    return plan?.status === 'running' ? plan.id : null
  }
  const warn = cause => logger.warn(`dsh-nightshift: ${cause?.message ?? cause}`)
  for (const { sessionId } of store.sessions()) {
    const key = running(sessionId)
    if (key) {
      runs.set(sessionId, key)
      await knowledge.snapshot(key, { resume: true }).catch(warn)
    }
  }
  const unsubscribe = store.subscribe(id => {
    const previous = runs.get(id)
    const next = running(id)
    if (previous && previous !== next) {
      runs.delete(id)
      void knowledge.release(previous).catch(warn)
    }
    if (next) runs.set(id, next)
  })
  const forAgent = id => {
    const key = running(id)
    if (!key) return knowledge
    const snapshot = knowledge.forRun(key)
    if (!snapshot) throw fail('unavailable', '本轮知识库快照不可用，不能改用其他版本')
    return snapshot
  }
  const scoped = { ...knowledge, memory(id) {
    const key = running(id)
    if (key && !knowledge.forRun(key)) return {
      pinned: [{ id: '快照缺失', title: '快照缺失', body: '本轮知识快照不可用，请暂停操作并告知用户，不要改用其他版本。' }], catalog: [], scripts: [],
    }
    return forAgent(id).memory()
  } }
  for (const method of ['read', 'search', 'list']) {
    scoped[method] = (...args) => (scope.getStore() ?? knowledge)[method](...args)
  }

  async function refresh() {
    await ledger.refresh()
    await service.retryPendingRuns()
  }
  async function configure({ url, user }) {
    const view = await client.configure({ url, user }, next => {
      const current = client.view()
      if (!current.configured || current.connectionId === next.connectionId) return
      if (service.anyRunning() || nightly.underWay()) throw fail('invalid-state', '请先结束当前执行或夜航，再切换团队或名字')
    })
    if (view.configured) await Promise.all([refresh(), knowledge.refresh()])
    return view
  }
  const disconnect = client.onChange((next, old) => {
    if (next.user && next.connectionId === old.connectionId) return
    ledger.clear()
    if (!service.anyRunning()) knowledge.clear()
  })
  function wrap(tool) {
    const action = tool.name.slice('nightshift_'.length)
    const reads = ['knowledge', 'knowledge_search', 'knowledge_read'].includes(action)
    const needsLedger = /^(jobs|job_read|job_gaps|history|task_save|plan_done|begin|plan)$/.test(action)
    return { ...tool, async execute(args, exec) {
      try {
        if (action === 'dispatch') forAgent(exec?.agent?.id)
        const otherRun = action === 'worker_history' && args.run_id && args.run_id !== store.peek(exec?.agent?.id)?.plan?.id
        if (needsLedger || otherRun) await refresh()
        if (action.startsWith('knowledge')) {
          const id = exec?.agent?.id
          return await knowledge.withAgent(id, () => scope.run(reads ? forAgent(id) : knowledge, () => tool.execute(args, exec)))
        }
        return await ledger.withAgent(exec?.agent?.id, () => {
          if (['jobs', 'job_read', 'job_gaps'].includes(action)) ledger.remember()
          return tool.execute(args, exec)
        })
      } catch (cause) {
        return { ok: false, reason: cause?.code ?? 'unavailable', text: String(cause?.message ?? cause) }
      }
    } }
  }
  return { scoped, refresh, configure, wrap, close() {
    disconnect()
    unsubscribe()
    scope.disable()
    knowledge.close()
    ledger.close()
  } }
}
