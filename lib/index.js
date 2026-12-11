import os from 'node:os'
import path from 'node:path'

import { createHost } from './host.js'
import { createKnowledgeStore } from './knowledge-store.js'
import { createKnowledgeSync } from './knowledge-sync.js'
import { createLedger } from './ledger.js'
import { createLedgerCollections } from './ledger-sync.js'
import { createNightly } from './nightly.js'
import { createPersonal } from './personal.js'
import { registerPrompt } from './prompt.js'
import { createRoutes } from './routes.js'
import { createServers } from './servers.js'
import { createService } from './service.js'
import { createStore } from './store.js'
import { createTools } from './tools.js'

export const name = 'nightshift'
export const inject = ['tools', 'subagents', 'sessionController', 'systemPrompt', 'webServer', 'connection']
export const VERSION = '0.6.0'

const COMMAND = 'nightshift'

export async function apply(ctx) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const dir = path.join(home, 'nightshift')
  const store = createStore({ dir, logger: ctx.logger })
  await store.load()
  const ledger = createLedger({ dir, logger: ctx.logger })
  await ledger.load({ legacy: store.sessions() })
  // This machine's own values for the knowledge base's {个人:…} marks; never synced.
  const personal = createPersonal({ file: path.join(dir, 'personal.json'), logger: ctx.logger })
  await personal.load()
  const knowledge = createKnowledgeStore({ dir: process.env.NIGHTSHIFT_KNOWLEDGE_DIR || path.join(dir, 'knowledge'), logger: ctx.logger, personal })
  const servers = createServers({ dir, knowledgeDir: knowledge.dir, logger: ctx.logger })
  await servers.migrate().catch(cause => ctx.logger.warn(`dsh-nightshift: 查询命令改为团队共用失败：${cause?.message ?? cause}`))
  await servers.load()
  await knowledge.migrate(path.join(dir, 'memory', 'templates')).catch(cause => ctx.logger.warn(`dsh-nightshift: 模板迁入知识库失败：${cause?.message ?? cause}`))
  await knowledge.refresh().catch(cause => ctx.logger.warn(`dsh-nightshift: 读取知识库失败：${cause?.message ?? cause}`))
  const host = createHost(ctx, ctx.logger)
  // Who runs this machine: every run filed here says so, the team's job table shows it.
  const me = { user: (() => { try { return os.userInfo().username } catch { return process.env.USERNAME || process.env.USER || '未知' } })(), host: os.hostname() }
  const nightly = createNightly({ dir, knowledgeDir: knowledge.dir, ledger, me, logger: ctx.logger })
  await nightly.load()
  let service = null
  const knowledgeSync = createKnowledgeSync({
    knowledge,
    collections: [...createLedgerCollections({ ledger, me }), servers.collection, nightly.collection],
    configFile: path.join(dir, 'knowledge.json'),
    busy: () => service?.anyRunning() ?? false,
    logger: ctx.logger,
  })
  await knowledgeSync.load()
  service = createService({ store, ledger, knowledge, knowledgeSync, nightly, servers, host, me, logger: ctx.logger })
  nightly.connect(service)

  ctx.effect(() => {
    const disposers = createTools({ service, knowledge, knowledgeSync, personal }).map(definition => ctx.tools.register(definition))
    // A Router dispatches through Nightshift only, so every Worker is tracked.
    const guard = ctx.tools.guard(execution => {
      if (!execution.agent || !service.isEntered(execution.agent.id)) return undefined
      if (['subagent', 'subagent_fork', 'send_message'].includes(execution.name)) {
        return '夜班 Router 请用 nightshift_dispatch / nightshift_followup 管理 Worker'
      }
      return undefined
    })
    return () => {
      guard()
      disposers.forEach(dispose => dispose())
    }
  }, 'nightshift: tools')

  ctx.effect(() => {
    const disposers = createRoutes({ ctx, service, store, ledger, knowledge, knowledgeSync, personal, servers, nightly, logger: ctx.logger }).map(route => ctx.webServer.register(route))
    return () => disposers.forEach(dispose => dispose())
  }, 'nightshift: routes')

  ctx.effect(() => registerPrompt({ ctx, service, knowledge }), 'nightshift: prompt')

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
  // On start the knowledge base and the job table take in what changed on the wiki meanwhile (not while a run goes on).
  void knowledgeSync.request('DSH 启动')

  ctx.effect(() => () => service.close(), 'nightshift: service')
  // The runner machine's clock: tonight's plan at the set time, the run at the start time.
  ctx.effect(() => nightly.schedule(), 'nightshift: nightly')
  ctx.logger.info(`dsh-nightshift v${VERSION} 已挂载，数据目录 ${dir}`)
}
