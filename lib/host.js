import { randomUUID } from 'node:crypto'

import { fail } from './model.js'

/**
 * Thin adapters over the DSH services Nightshift uses, so the service layer
 * talks in domain terms and every Host quirk lives in one place.
 */
export function createHost(ctx, logger) {
  function service(name) {
    try {
      return (ctx?.root ?? ctx)?.get?.(name) ?? ctx?.get?.(name)
    } catch {
      return undefined
    }
  }

  function require(name, method) {
    const value = service(name)
    if (typeof value?.[method] !== 'function') throw fail('unavailable', `宿主没有 ${name}.${method}`)
    return value
  }

  return {
    /** Queue a message into a Session's conversation. */
    async prompt(sessionId, text) {
      await require('sessionController', 'prompt').prompt({
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, new AbortController().signal)
    },

    /**
     * A new top-level Session, in the same workspace as Session `near` when
     * there is one (else at its working directory), titled `title`.
     */
    async createSession({ near, title }) {
      const controller = require('sessionController', 'create')
      let request = {}
      if (near) {
        const workspace = service('workspaceRegistry')?.list?.()?.find(item => item.sessionIds?.includes(near))
        if (workspace?.id) {
          request = { workspaceId: workspace.id }
        } else {
          const cwd = await Promise.resolve(controller.inspect?.(near)).then(value => value?.meta?.cwd, () => undefined)
          if (cwd) request = { cwd }
        }
      }
      const created = await controller.create(request)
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

    /** Start a Worker subagent; resolves once it is running, `result` settles when it ends. */
    spawn({ parent, childId, name, label, prompt, signal }) {
      return require('subagents', 'startActivation').startActivation({
        provider: 'spawn',
        label,
        name,
        childId,
        prompt: [{ type: 'text', text: prompt }],
        parent,
        signal,
        delivery: 'caller',
      })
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

    /** Create or update a daily DSH Schedule that prompts `sessionId`. */
    async upsertDaily({ id, sessionId, title, prompt, time, timeZone }) {
      const scheduler = require('schedule', 'create')
      const timing = { kind: 'daily', daily: { time, time_zone: timeZone } }
      const target = { kind: 'session', sessionId }
      const signal = new AbortController().signal
      const record = id
        ? await scheduler.edit({ id, action: 'update', patch: { timing, prompt, target, active: true } }, sessionId, signal)
        : await scheduler.create({ title, prompt, timing, target }, sessionId, signal)
      if (record?.code) throw fail('unavailable', `DSH 定时操作失败：${record.code}`)
      if (!record?.id || record.status !== 'active') throw fail('unavailable', 'DSH 定时没有返回活动状态')
      return record.id
    },

    /** @returns whether the Schedule is confirmed inactive. */
    async deactivate(id, sessionId) {
      try {
        const record = await require('schedule', 'edit').edit({ id, action: 'update', patch: { active: false } }, sessionId, new AbortController().signal)
        return Boolean(record && !record.code && record.status !== 'active' && record.active !== true)
      } catch (cause) {
        logger?.warn?.(`dsh-nightshift: 停用定时 ${id} 失败：${cause?.message ?? cause}`)
        return false
      }
    },
  }
}
