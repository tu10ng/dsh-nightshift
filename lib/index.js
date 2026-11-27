import os from 'node:os'
import path from 'node:path'

import { registerPrompt } from './prompt.js'
import { createRoutes } from './routes.js'
import { createService } from './service.js'
import { createStore } from './store.js'
import { createTemplateStore } from './template-store.js'
import { createTools } from './tools.js'

export const name = 'nightwatch'
export const inject = ['tools', 'subagents', 'sessionController', 'systemPrompt', 'webServer', 'schedule', 'connection']
export const VERSION = '0.4.0'

/** The one entry point into Router mode; the panel is only a view of its state. */
const COMMAND = 'nightwatch'

export async function apply(ctx) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const store = createStore({ file: path.join(home, 'nightwatch', 'state.json'), logger: ctx.logger })
  await store.load()
  // Prompt templates are this plugin's own data, kept outside the installed
  // package so an upgrade or uninstall never treats them as program files.
  const templateDir = path.join(home, 'nightwatch', 'memory', 'templates')
  const templateStore = createTemplateStore({ dir: templateDir, logger: ctx.logger })
  const service = createService({ ctx, store, templateStore, logger: ctx.logger })

  ctx.effect(() => {
    const disposers = createTools({ service, templates: templateStore }).map(definition => ctx.tools.register(definition))
    // Only a Session the user explicitly put into Router mode is fenced off the
    // ordinary subagent tools; durable state alone must not change a role.
    const guard = ctx.tools.guard(execution => {
      if (!execution.agent || !service.isEntered(execution.agent.id)) return undefined
      if (['subagent', 'subagent_fork', 'send_message'].includes(execution.name)) {
        return 'Nightwatch Router 请使用 nightwatch_dispatch / nightwatch_followup 维护框架任务，不直接操作普通 Subagent 工具'
      }
      return undefined
    })
    return () => {
      guard()
      disposers.forEach(dispose => dispose())
    }
  }, 'nightwatch: tools')

  ctx.effect(() => {
    const routes = createRoutes({ service, store, ctx, logger: ctx.logger })
    const disposers = routes.map(route => ctx.webServer.register(route))
    return () => disposers.forEach(dispose => dispose())
  }, 'nightwatch: routes')

  ctx.effect(() => registerPrompt({ ctx, service }), 'nightwatch: prompt')

  // The command is the role switch. The right Sidebar only mirrors the state it
  // produces, so bare /nightwatch, /nightwatch <需求> and /nightwatch off can
  // never disagree with what the Host believes.
  ctx.inject(['commands'], commandCtx => {
    commandCtx.commands.register({
      definitionId: 'dsh-nightwatch',
      name: COMMAND,
      description: '进入或退出夜间巡航（Router 模式）',
      input: { hint: '[off|需求描述]' },
      // The requirement is delivered as a real user message, so the command log
      // must not duplicate it.
      recordInput: false,
      async handler({ agent, rawInput }) {
        const sessionId = agent?.session?.id
        if (!sessionId) return { kind: 'error', text: '夜间巡航：当前没有可用的 Session' }
        const value = String(rawInput ?? '').trim()
        if (value === 'off') {
          try {
            await service.exit(sessionId)
          } catch (cause) {
            return { kind: 'error', text: `夜间巡航：${String(cause?.message ?? cause)}` }
          }
          return { kind: 'success', text: '夜间巡航：已退出 Router 模式（计划、历史与报告保留）。' }
        }
        try {
          await service.enter(sessionId)
          if (value) await service.deliver(sessionId, value)
        } catch (cause) {
          return { kind: 'error', text: `夜间巡航：${String(cause?.message ?? cause)}` }
        }
        return {
          kind: 'success',
          text: value
            ? '夜间巡航：已进入 Router 模式，需求已作为用户消息发送，可在对话中继续讨论。'
            : '夜间巡航：已进入 Router 模式，可在对话中讨论需求。',
        }
      },
    })
  })

  // Host restart: tell a still-running Router once, at startup, to verify the
  // previous Worker before dispatching again. Never from a read path, and never
  // reported as success when the notification itself failed.
  void service.recover().then(result => {
    if (result.failed.length > 0) {
      ctx.logger.warn(`dsh-nightwatch: 重启恢复通知失败 ${result.failed.length} 个 Session（已在状态里标记，可在面板重试通知）：${result.failed.join(', ')}`)
    }
  }).catch(cause => {
    ctx.logger.warn(`dsh-nightwatch: 中断恢复检查失败：${cause?.message ?? cause}`)
  })

  ctx.effect(() => () => service.close(), 'nightwatch: service')
  ctx.logger.info(`dsh-nightwatch v${VERSION} 已挂载，状态文件 ${path.join(home, 'nightwatch', 'state.json')}，模板目录 ${templateDir}`)
}
