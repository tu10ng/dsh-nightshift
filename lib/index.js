import os from 'node:os'
import path from 'node:path'

import { createHost } from './host.js'
import { createTeamClient } from './team-client.js'
import { createTeamKnowledge } from './team-knowledge.js'
import { createTeamLedger } from './team-ledger.js'
import { createTeamRuntime } from './team-runtime.js'
import { createNightly } from './nightly.js'
import { createPersonal } from './personal.js'
import { registerPrompt } from './prompt.js'
import { createRoutes } from './routes.js'
import { createServers } from './servers.js'
import { createEnvironmentPreview } from './environment-preview.js'
import { createService } from './service.js'
import { createStore } from './store.js'
import { createTools } from './tools.js'

export const name = 'nightshift'
export const inject = ['tools', 'subagents', 'sessionController', 'workspaceController', 'systemPrompt', 'webServer', 'connection']
export const VERSION = '0.6.0'

const COMMAND = 'nightshift'

export async function apply(ctx) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const dir = path.join(home, 'nightshift')
  const store = createStore({ dir, logger: ctx.logger })
  await store.load()
  const logger = ctx.logger
  const client = await createTeamClient({ dir, logger })
  const ledger = await createTeamLedger({ client, dir, logger, legacy: store.sessions() })
  // This machine's own values for the knowledge base's {个人:…} marks; never synced.
  const personal = createPersonal({ file: path.join(dir, 'personal.json'), logger: ctx.logger })
  await personal.load()
  // Never repurpose the legacy knowledge directory: it may still need importing.
  const knowledge = await createTeamKnowledge({ client, dir: path.join(dir, 'team-cache'), logger, personal })
  const settings = { dir, knowledgeDir: () => knowledge.dir, logger, client, personal }
  const servers = createServers(settings)
  await servers.load()
  const host = createHost(ctx, logger, path.resolve(home, 'nightshift-workspace'))
  // Who runs this machine: every run filed here says so, the team's job table shows it.
  const me = { user: (() => { try { return os.userInfo().username } catch { return process.env.USERNAME || process.env.USER || '未知' } })(), host: os.hostname() }
  const nightly = createNightly({ ...settings, ledger, me })
  await nightly.load()
  const service = createService({ store, ledger, knowledge, client, personal, nightly, host, me, logger })
  const team = await createTeamRuntime({ client, ledger, knowledge, store, service, nightly, logger })
  servers.environment = createEnvironmentPreview({ client, service, store, host, personal })
  nightly.connect(service)

  ctx.effect(() => {
    const definitions = createTools({ service, knowledge: team.scoped, personal, servers }).map(team.wrap)
    const scoped = definitions.filter(tool => tool.name.startsWith('nightshift_server_') || tool.name.startsWith('nightshift_impact_'))
    const disposers = definitions.filter(tool => !scoped.includes(tool)).map(tool => ctx.tools.register(tool))
    // DSH captures a tool list for each agent at each step. Keep the resource
    // tools out of ordinary conversations, including after exiting 夜班.
    const visible = agent => {
      if (!agent) return scoped
      const worker = service.workerOf(agent.id)
      const owner = worker?.sessionId ?? agent.id
      if (!service.isEntered(owner) || service.isNight(owner)) return []
      if (worker) return scoped.filter(tool => tool.name === 'nightshift_server_claim')
      return scoped.filter(tool => tool.name.startsWith('nightshift_impact_') === service.impactOnly(owner))
    }
    if (ctx.tools.include) disposers.push(ctx.tools.include({
      get: (name, agent) => visible(agent).find(tool => tool.name === name),
      getAll: visible,
    }))
    else logger.warn('当前 DSH 不支持按会话注册服务器工具，请更新 DSH')
    // A Router dispatches through Nightshift only, so every Worker is tracked.
    const stopping = typeof ctx.on === 'function' ? ctx.on('agent/turn-stopping', ({ agent, signal }) => {
      if (signal.aborted) return
      const work = service.unfinished(agent.id)
      if (!work) return
      agent.steer({
        source: { kind: 'user' },
        content: [{ type: 'text', text: `【夜班】任务尚未提交最终结果，仍有未完成工作。遇到问题先用 send_message 联系 Router，等决定用 wait_agent，不得自行补救；后台命令用 job_output(wait=true) 收集。任务做完或确实无法继续时用 nightshift_report 提交结果。` }],
      })
      }) : () => {}
    const lifecycle = service.lifecycleAvailable ? service.lifecycle(({ id, stopReason, lastAssistantMessage }) => {
      if (service.workerOf(id)) void service.workerEnded({ id, stopReason, lastAssistantMessage })
    }) : null

    const guard = ctx.tools.guard(execution => {
      const id = execution.agent?.id
      if (!id) return undefined
      if (service.workerOf(id)) {
        service.workerActivity(id, execution.name)
        if (['subagent', 'subagent_fork'].includes(execution.name)) return '任务由 Router 下发；需要协助时用 send_message 联系 Router。'
        return undefined
      }
      if (service.impactOnly(id) && !['nightshift_job_read', 'nightshift_knowledge_search', 'nightshift_knowledge_read', 'nightshift_knowledge', 'nightshift_impact_done', 'nightshift_impact_files'].includes(execution.name)) return '这是只读 PR 分析会话，只能查作业、知识库和 PR，提交作业单。'
      if (!service.isEntered(id)) return undefined
      if (execution.name === 'wait_agent') return '夜班 Router 请处理已有待办，只剩等待 Worker 时直接结束当前回合，框架会自动唤醒你。'
      if (['subagent', 'subagent_fork'].includes(execution.name)) {
        return '夜班 Router 请用 nightshift_dispatch / nightshift_followup 管理 Worker'
      }
      return undefined
    })
    return () => {
      if (typeof lifecycle === 'function') lifecycle()
      stopping()
      guard()
      disposers.forEach(dispose => dispose())
    }
  }, 'nightshift: tools')

  ctx.effect(() => {
    const disposers = createRoutes({ ctx, service, store, ledger, knowledge, client, team, personal, servers, nightly, logger }).map(route => ctx.webServer.register(route))
    return () => disposers.forEach(dispose => dispose())
  }, 'nightshift: routes')

  ctx.effect(() => registerPrompt({ ctx, service, knowledge: team.scoped }), 'nightshift: prompt')

  ctx.inject(['commands'], commandCtx => {
    commandCtx.commands.register({
      definitionId: 'dsh-nightshift',
      name: COMMAND,
      description: '进入或退出夜班（Router 模式）',
      input: { hint: '[on|off|需求描述]' },
      // The requirement is sent as a real user message; don't log it twice.
      recordInput: false,
      async handler({ agent, rawInput }) {
        const sessionId = agent?.session?.id
        if (!sessionId) return { kind: 'error', text: '夜班：当前没有可用的 Session' }
        const raw = String(rawInput ?? '').trim()
        // `/nightshift on` is entering too, not a requirement.
        const value = raw === 'on' ? '' : raw
        try {
          if (value === 'off') {
            await service.exit(sessionId)
            return { kind: 'success', text: '夜班：已退出 Router 模式，计划与历史都保留。' }
          }
          await service.enter(sessionId)
          if (value) await service.deliver(sessionId, value)
        } catch (cause) {
          return { kind: 'error', text: `夜班：${cause?.message ?? cause}` }
        }
        return {
          kind: 'success',
          text: value ? '夜班：已进入 Router 模式，需求已发送。' : '夜班：已进入 Router 模式，在对话里描述需求即可。',
        }
      },
    })
  })

  void service.recover().catch(cause => ctx.logger.warn(`dsh-nightshift: 重启恢复通知失败：${cause?.message ?? cause}`))
  if (client.view().configured) {
    void Promise.all([team.refresh(), knowledge.refresh()]).catch(cause => logger.warn(`夜班团队服务：${cause.message}`))
  }
  ctx.effect(() => () => { team.close(); service.close() }, 'nightshift: service')
  // The runner machine's clock: tonight's plan at the set time, the run at the start time.
  ctx.effect(() => nightly.schedule(), 'nightshift: nightly')
  ctx.logger.info(`dsh-nightshift v${VERSION} 已挂载，数据目录 ${dir}`)
}
