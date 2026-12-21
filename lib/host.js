import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'

import { fail } from './model.js'

/**
 * Thin adapters over the DSH services Nightshift uses, so the service layer
 * talks in domain terms and every Host quirk lives in one place.
 */
export function createHost(ctx, logger, workspaceDir) {
  /** An injected service by its property; others by `get`, here or at the root (a Host may refuse reading `ctx.root` uninjected). */
  function service(name) {
    for (const read of [() => ctx?.[name], () => ctx?.get?.(name), () => ctx?.root?.get?.(name)]) {
      try {
        const value = read()
        if (value) return value
      } catch {}
    }
    return undefined
  }

  function require(name, method) {
    const value = service(name)
    if (typeof value?.[method] !== 'function') throw fail('unavailable', `宿主没有 ${name}.${method}`)
    return value
  }

  const lifecycleAvailable = typeof ctx?.on === 'function'
  return {
    lifecycleAvailable,
    lifecycle(onEnd, onStart) {
      if (!lifecycleAvailable) return false
      const starts = ctx.on('subagent/start', onStart)
      const ends = ctx.on('subagent/end', onEnd)
      return () => { starts(); ends() }
    },

    /** Steering wakes idle routers too, and avoids a next-turn backlog while busy. */
    async prompt(sessionId, text, mode = 'queue') {
      await require('sessionController', 'prompt').prompt({
        requestId: randomUUID(),
        sessionId,
        mode: mode === 'steer' ? 'queue' : mode,
        content: [{ type: 'text', text }],
      }, new AbortController().signal)
    },

    /** The controller serializes create-or-reuse by canonical directory, even across concurrent launches. */
    async createSession({ title }) {
      const controller = require('sessionController', 'create')
      const workspaces = require('workspaceController', 'create')
      await mkdir(workspaceDir, { recursive: true })
      const { workspace, created: first } = await workspaces.create({ path: workspaceDir })
      const workspaceId = workspace?.workspaceId
      if (!workspaceId) throw fail('unavailable', 'DSH 没有返回夜班工作区 ID')
      if (first) {
        try {
          await workspaces.rename({ workspaceId, title: '夜班' })
        } catch (cause) {
          // A title collision must not redirect work to another directory or prevent a scheduled run.
          logger?.warn?.(`dsh-nightshift: 夜班工作区命名失败，沿用原名：${cause?.message ?? cause}`)
        }
      }
      const created = await controller.create({ workspaceId })
      if (!created?.sessionId) throw fail('unavailable', 'DSH 没有返回新会话')
      if (title) {
        await Promise.resolve(controller.rename?.({ sessionId: created.sessionId, title }))
          .catch(cause => logger?.warn?.(`dsh-nightshift: 新会话命名失败：${cause?.message ?? cause}`))
      }
      return created.sessionId
    },

    /** Best-effort: stop the Session's current turn. */
    cancel(sessionId) {
      try {
        service('sessionController')?.cancel?.({ sessionId })
      } catch (cause) {
        logger?.warn?.(`dsh-nightshift: 中断 Router 回合失败：${cause?.message ?? cause}`)
      }
    },

    /** Start a Worker subagent; DSH owns settlement notices, Nightshift records the task result. */
    spawn({ parent, childId, name, label, prompt, signal }) {
      return require('subagents', 'startActivation').startActivation({
        provider: 'spawn',
        label,
        name,
        childId,
        prompt: [{ type: 'text', text: prompt }],
        parent,
        signal,
        delivery: 'parent',
      })
    },

    // Read committed events only. A cold open can synthesize interrupted-tool
    // results in memory; those are not evidence of what the Worker observed.
    async workerEvents(parentId, id, signal) {
      const live = service('sessions')?.get(id)
      const data = live ?? await require('sessionData', 'open').open(id, { mode: 'read', signal })
      if (data.header.id !== id || data.header.parentSession !== parentId) throw fail('unavailable', 'Worker 归属不符')
      return data.readEvents(data.inheritedEventCount, data.persistedEventCount ?? data.seq)
    },

    async send(parent, workerSessionId, text, signal) {
      await require('subagents', 'sendMessage').sendMessage(parent, workerSessionId, [{ type: 'text', text }], { signal })
    },

    /** @returns whether the interrupt request could be issued. */
    interrupt(workerSessionId) {
      const subagents = service('subagents')
      if (!workerSessionId || typeof subagents?.interrupt !== 'function') return false
      try {
        void Promise.resolve(subagents.interrupt(workerSessionId, { kind: 'user' })).catch(cause => {
          logger?.warn?.(`dsh-nightshift: 中断 Worker ${workerSessionId} 失败：${cause?.message ?? cause}`)
        })
        return true
      } catch (cause) {
        logger?.warn?.(`dsh-nightshift: 中断 Worker ${workerSessionId} 失败：${cause?.message ?? cause}`)
        return false
      }
    },
  }
}
