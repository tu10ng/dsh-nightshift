import os from 'node:os'
import path from 'node:path'

import { createClientUpdates } from './client-updates.js'
import { createCapabilities } from './capabilities.js'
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
export const HOT_UPDATE = 1
export const inject = ['tools', 'subagents', 'sessions', 'sessionData', 'sessionController', 'workspaceController', 'systemPrompt', 'webServer', 'connection']
export const VERSION = typeof NIGHTSHIFT_RELEASE_VERSION === 'string' ? NIGHTSHIFT_RELEASE_VERSION : '0.6.0'

const COMMAND = 'nightshift'

export async function apply(ctx, config, loaderStatus) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const dir = path.join(home, 'nightshift')
  const store = createStore({ dir, logger: ctx.logger })
  await store.load()
  const logger = ctx.logger
  const client = await createTeamClient({ dir, logger })
  if (loaderStatus) loaderStatus.managed = true
  const updates = createClientUpdates({ dir, client, store, logger, version: VERSION, installedVersion: loaderStatus?.installed, loaderStatus })
  let active = 0
  const track = fn => async (...args) => {
    active++
    try { return await fn(...args) } finally { active-- }
  }
  // This machine's own values for the knowledge base's {个人:…} marks; never synced.
  const personal = createPersonal({ file: path.join(dir, 'personal.json'), logger: ctx.logger })
  await personal.load()
  const ledger = await createTeamLedger({ client, dir, logger, personal, legacy: store.sessions() })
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
  const capabilities = createCapabilities(store, servers)
  const service = createService({ capabilities, store, ledger, knowledge, client, personal, nightly, host, me, logger })
  ctx.effect(() => () => service.close(), 'nightshift: service')
  const team = await createTeamRuntime({ client, ledger, knowledge, store, service, nightly, logger })
  ctx.effect(() => () => team.close(), 'nightshift: team')
  team.refresh = track(team.refresh)
  servers.environment = createEnvironmentPreview({ client, service, store, host, personal })
  nightly.connect(service)

  if (loaderStatus) {
    // A model step pins the exact tool objects, even before execute() begins.
    let agents
    ctx.inject(['agents'], scope => {
      scope.effect(() => {
        agents = scope.agents
        return () => { agents = undefined }
      }, 'nightshift: active agents')
    })
    const running = id => agents?.get(id)?.status === 'running'
    loaderStatus.busy = () => active > 0 || store.writing() || nightly.inProgress() || store.sessions().some(({ sessionId, entered, plan }) =>
      (plan && !['finished', 'stopped'].includes(plan.status)) || servers.environment.pending(sessionId) || (entered && running(sessionId)) ||
      Object.values(plan?.states ?? {}).some(task => task.worker?.sessionId && running(task.worker.sessionId)))
  }

  ctx.effect(() => {
    const definitions = createTools({ capabilities, service, knowledge: team.scoped, personal, servers }).map(team.wrap)
    for (const tool of definitions) tool.execute = track(tool.execute)
    // DSH asks without an agent for its registry, and with an agent at each step.
    // Resolve the role on every lookup, including after exit and Worker recovery.
    const knowledgeReads = ['nightshift_knowledge', 'nightshift_knowledge_search', 'nightshift_knowledge_read']
    const analysis = new Set([...knowledgeReads, 'nightshift_job_read', 'nightshift_impact_files', 'nightshift_impact_done'])
    const workerTools = new Set([...knowledgeReads, 'nightshift_report', 'nightshift_status'])
    const select = predicate => new Map(definitions.filter(({ name }) => predicate(name)).map(tool => [tool.name, tool]))
    const routerTool = name => name !== 'nightshift_report' && !name.startsWith('nightshift_impact_')
    const registry = select(() => true)
    const ordinary = new Map()
    const router = select(name => routerTool(name) && name !== 'nightshift_schedule')
    const nightRouter = select(name => routerTool(name) && name !== 'nightshift_pause' && !name.startsWith('nightshift_server_'))
    const analyst = select(name => analysis.has(name))
    const worker = select(name => workerTools.has(name) || name === 'nightshift_server_claim')
    const nightWorker = select(name => workerTools.has(name))
    const visible = agent => {
      if (!agent) return registry
      const binding = service.workerOf(agent.id)
      const owner = binding?.sessionId ?? agent.id
      if (!service.isEntered(owner)) return ordinary
      if (binding) return service.isNight(owner) ? nightWorker : worker
      if (service.impactOnly(owner)) return analyst
      return capabilities.visible(owner, service.isNight(owner) ? nightRouter : router)
    }
    if (!ctx.tools.include) throw new Error('夜班需要按会话提供工具，请更新 DSH')
    const disposeTools = ctx.tools.include({
      get: (name, agent) => visible(agent).get(name),
      getAll: agent => [...visible(agent).values()],
    })
    // A Router dispatches through Nightshift only, so every Worker is tracked.
    const lifecycle = service.lifecycleAvailable ? service.lifecycle(info => {
      if (service.workerOf(info.id)) void service.workerEnded(info).catch(cause => logger.warn(`Worker 停止通知失败：${cause.message}`))
    }, info => {
      if (service.workerOf(info.id)) service.workerStarted(info)
    }) : null

    const guard = ctx.tools.guard(execution => {
      const id = execution.agent?.id
      if (!id) return undefined
      if (service.workerOf(id)) {
        service.workerActivity(id, execution.name)
        if (['subagent', 'subagent_fork'].includes(execution.name)) return '任务由 Router 下发；需要协助时用 send_message 联系 Router。'
        return undefined
      }
      if (service.impactOnly(id) && !analyst.has(execution.name)) return '这是只读 PR 分析会话，只能查作业、知识库和 PR，提交作业单。'
      if (!service.isEntered(id)) return undefined
      if (execution.name === 'wait_agent') return '夜班 Router 请处理已有待办，只剩等待 Worker 时直接结束当前回合，框架会自动唤醒你。'
      if (['subagent', 'subagent_fork'].includes(execution.name)) {
        return '夜班 Router 请用 nightshift_dispatch 管理 Worker'
      }
      return undefined
    })
    return () => {
      if (typeof lifecycle === 'function') lifecycle()
      guard()
      disposeTools()
    }
  }, 'nightshift: tools')

  const streams = new AbortController()
  ctx.effect(() => () => streams.abort(), 'nightshift: streams')
  const routes = createRoutes({ ctx, service, store, ledger, knowledge, client, team, personal, servers, nightly, logger, pluginVersion: VERSION, updates, signal: streams.signal })
  for (const route of routes) {
    if (!route.path.endsWith('/stream')) route.handler = track(route.handler)
    ctx.effect(() => ctx.webServer.register(route), `nightshift: ${route.path}`)
  }

  ctx.effect(() => registerPrompt({ ctx, capabilities, service, knowledge: team.scoped }), 'nightshift: prompt')

  ctx.inject(['commands'], commandCtx => {
    commandCtx.commands.register({
      definitionId: 'dsh-nightshift',
      name: COMMAND,
      description: '进入或退出夜班（Router 模式）',
      input: { hint: '[on|off|需求描述]' },
      // The requirement is sent as a real user message; don't log it twice.
      recordInput: false,
      handler: track(async ({ agent, rawInput }) => {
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
      }),
    })
  })

  void track(service.recover)().catch(cause => logger.warn(`dsh-nightshift: 重启恢复通知失败：${cause?.message ?? cause}`))
  if (client.view().configured) {
    void track(knowledge.refresh)().catch(cause => logger.warn(`夜班团队服务：${cause.message}`))
    void team.refresh().catch(cause => logger.warn(`夜班团队服务：${cause.message}`))
  }
  // The runner machine's clock: tonight's plan at the set time, the run at the start time.
  ctx.effect(() => nightly.schedule(track(nightly.tick)), 'nightshift: nightly')
  ctx.effect(() => updates.start(), 'nightshift: team heartbeat')
  ctx.logger.info(`dsh-nightshift v${VERSION} 已挂载，数据目录 ${dir}`)
}
