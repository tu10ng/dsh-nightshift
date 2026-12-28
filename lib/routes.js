import { fail, stageOf } from './model.js'
import { diagnostics } from './diagnostics.js'
import { prTimeline } from './pr-timeline.js'

const MAX_BODY_BYTES = 1024 * 1024
const PING_MS = 25_000

const STATUS = {
  'invalid-request': 400,
  'not-entered': 409,
  'invalid-state': 409,
  'stale-plan': 409,
  'router-only': 403,
  'worker-only': 403,
  'unknown-task': 404,
  'unknown-run': 404,
  'unknown-entry': 404,
  'unknown-job': 404,
  'ambiguous-job': 400,
  'unknown-goal': 400,
  unavailable: 503,
  forbidden: 403,
  'not-configured': 409,
  conflict: 409,
  'not-found': 404,
  'identity-changed': 409,
  'version-mismatch': 409,
  'team-unavailable': 503,
}

function sendJson(response, status, payload) {
  if (response.writableEnded) return
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(JSON.stringify(payload))
}

async function readJson(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw fail('invalid-request', '请求体过大')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw fail('invalid-request', '请求体不是合法 JSON')
  }
}

function query(request) {
  return new URL(request.url ?? '/', 'http://localhost').searchParams
}

function required(value, field) {
  const result = String(value ?? '').trim()
  if (!result) throw fail('invalid-request', `${field} 必填`)
  return result
}

export function createRoutes({ ctx, service, store, ledger, knowledge, client, team, personal, servers, nightly, logger, pluginVersion, updates, signal }) {
  // Unregistering a route does not close its existing event streams. End them
  // on disposal so EventSource reconnects to the new instance instead.
  function stream(response, push, unsubscribe) {
    return new Promise((resolve, reject) => {
      const ping = setInterval(() => {
        if (!response.writableEnded) response.write(': ping\n\n')
      }, PING_MS)
      ping.unref?.()
      const close = () => {
        response.off('close', close)
        signal?.removeEventListener('abort', close)
        clearInterval(ping)
        unsubscribe()
        if (!response.writableEnded && !response.destroyed) response.end()
        resolve()
      }
      response.once('close', close)
      signal?.addEventListener('abort', close, { once: true })
      if (signal?.aborted || response.destroyed || response.writableEnded) return close()
      try { push() } catch (cause) { reject(cause); close() }
    })
  }

  /**
   * Only requests the Host's connection layer accepts reach Nightshift. The
   * connection is injected (a Host refuses reading `ctx.root` uninjected); a
   * Host whose web server admits each route before it runs has no
   * `requestRejection`, nothing more to check.
   */
  function allowed(request, response) {
    let rejection
    try {
      const connection = ctx?.connection
      rejection = connection ? connection.requestRejection?.(request) : 403
    } catch (cause) {
      logger?.warn?.(`dsh-nightshift: 连接检查失败：${cause?.message ?? cause}`)
      rejection = 403
    }
    if (rejection === undefined || rejection === null || rejection === false) return true
    sendJson(response, typeof rejection === 'number' ? rejection : 403, { ok: false, reason: 'forbidden', error: '请求未通过宿主连接检查' })
    return false
  }

  function route(path, handlers) {
    return {
      kind: 'exact',
      path: `/api/nightshift${path}`,
      handler: async (request, response) => {
        const handler = handlers[request.method]
        if (!handler) {
          response.setHeader('allow', Object.keys(handlers).join(', '))
          sendJson(response, 405, { ok: false, reason: 'method-not-allowed', error: '不支持的请求方法' })
          return
        }
        if (!allowed(request, response)) return
        try {
          if (['/run', '/rerun', '/fill-jobs', '/nightly'].includes(path)) await team.refresh()
          if ((path === '/overview' || path === '/overview/stream') && client.view().configured) await team.refresh()
          const data = await handler(request, response)
          if (data !== undefined) sendJson(response, 200, { ok: true, data })
        } catch (cause) {
          const reason = cause?.code ?? 'internal'
          if (!STATUS[reason]) logger?.warn?.(`dsh-nightshift: ${request.method} ${request.url} 失败：${cause?.stack ?? cause}`)
          sendJson(response, STATUS[reason] ?? 500, { ok: false, reason, error: String(cause?.message ?? cause) })
        }
      },
    }
  }

  const overview = () => {
    const { connectionId, user } = client.view()
    const orders = store.sessions().filter(record => {
      const team = record.workOrder?.connectionId ?? record.runConnectionId
      return !record.night && (!team || team === connectionId)
    })
    return {
      ...service.overview(), machineFeature: nightly.machineFeature(), connectionId,
      connected: Boolean(user), editBase: ledger.editBase(),
      orderStages: Object.fromEntries(orders.map(record => [record.sessionId, stageOf(record)])),
    }
  }
  const ACTIONS = {
    enter: (id) => service.enter(id),
    exit: (id) => service.exit(id),
    'prepare-night': (id, body) => service.authorizeNight(id, body),
    confirm: (id, body) => service.confirm(id, String(body.planId ?? ''), body),
    start: (id, body) => service.start(id, String(body.planId ?? '')),
    'early-finish': (id) => service.requestEarlyFinish(id),
    stop: (id) => service.stop(id),
    notify: (id) => service.retryNotice(id),
  }

  return [
    route('/state', {
      GET: request => service.view(required(query(request).get('sessionId'), 'sessionId')),
    }),

    route('/diagnostics', {
      POST: async request => diagnostics({ ctx, store, personal, pluginVersion }, await readJson(request)),
    }),
    route('/diagnostics/evidence', {
      POST: async request => diagnostics({ ctx, store, personal, pluginVersion }, await readJson(request), true),
    }),

    route('/run', {
      GET: async request => {
        const editBase = ledger.editBase()
        const run = await service.runDetail(required(query(request).get('runId'), 'runId'))
        return { ...run, editBase: run.shared ? editBase : null }
      },
    }),

    route('/edit', {
      POST: async request => {
        const { action, input, base, id, offset, limit } = await readJson(request) ?? {}
        if (action === 'changes') return ledger.changes({ id, offset, limit })
        return ledger.withPage(base, async () => {
          if (action === 'restore') {
            const result = await ledger.restore(required(id, 'id'))
            return { ...result, editBase: ledger.editBase() }
          }
          if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('invalid-request', '缺少修改内容')
          if (input.attach_runs || input.delete) throw fail('invalid-request', '单元格编辑不支持导入或删除')
          const reason = String(input.reason ?? '').trim() || '用户在夜班页面修改'
          let text
          if (action === 'saveJob') {
            required(input.job, 'job')
            text = await service.saveJob({ ...input, note: String(input.note ?? '').trim() || reason })
          } else if (action === 'saveGoal' || action === 'saveFeature') {
            const definitions = action === 'saveGoal' ? ledger.goals() : ledger.features()
            if (!definitions.some(item => item.name === input.name)) throw fail('invalid-request', '找不到要修改的定义')
            text = await service[action]({ ...input, reason })
          } else if (action === 'editResults') {
            text = await service.editResults({ ...input, reason })
          } else throw fail('invalid-request', '不支持的编辑操作')
          return { text, editBase: ledger.editBase() }
        })
      },
    }),

    route('/version', {
      GET: () => updates?.view() ?? { version: pluginVersion },
      POST: async request => {
        const body = await readJson(request)
        if (body?.force === true) return updates.force(required(body.ticket, 'ticket'))
        return updates?.check() ?? { version: pluginVersion }
      },
    }),
    route('/overview', {
      GET: overview,
    }),

    /** Independent work order; old clients still send job ids and per-job maps. */
    route('/rerun', {
      POST: async request => {
        const body = await readJson(request)
        if (body.connectionId !== undefined && body.connectionId !== client.view().connectionId) throw fail('identity-changed', '团队已更改，请重新打开作业单')
        if (body.entries !== undefined) {
          if (!Array.isArray(body.entries)) throw fail('invalid-request', 'entries 应为作业单列表')
          return service.rerun(body.entries, {}, {}, body.requirement ?? '', await nightly.workOptions(body))
        }
        return service.rerun(body.jobs, body.inputs ?? {}, body.scopes ?? {}, body.requirement ?? '')
      },
    }),

    /** 作业表的「补充作业」：新开一个 Router 会话，让它按特性的取值排列组合建议还缺的作业，返回它的 id，由页面打开。 */
    route('/fill-jobs', {
      POST: () => service.fillJobs(),
    }),

    /** 作业表下面「不要的组合」的撤销。 */
    route('/declined', {
      POST: async request => {
        const body = await readJson(request)
        return service.undecline(required(body.id, 'id'))
      },
    }),

    /** 作业表、作业页归档或取消归档作业（jobs：一个或几个作业 id）。 */
    route('/job', {
      POST: async request => {
        const body = await readJson(request)
        const jobs = Array.isArray(body.jobs) ? body.jobs.map(id => String(id ?? '')) : [required(body.jobs, 'jobs')]
        if (body.action === 'archive') return { text: await service.archiveJobs({ jobs, note: '用户在作业表归档' }) }
        if (body.action === 'unarchive') return { text: await service.unarchiveJobs({ jobs }) }
        throw fail('invalid-request', `未知操作 ${body.action}`)
      },
    }),

    /** Pushes the shared overview whenever a run ends, a job changes, or any Session's record changes. */
    route('/overview/stream', {
      GET: (request, response) => {
        response.statusCode = 200
        response.setHeader('content-type', 'text/event-stream; charset=utf-8')
        response.setHeader('cache-control', 'no-store')
        response.setHeader('connection', 'keep-alive')
        response.setHeader('x-accel-buffering', 'no')
        response.flushHeaders?.()
        let timer = null
        const push = () => {
          timer = null
          if (!response.writableEnded) response.write(`data: ${JSON.stringify(overview())}\n\n`)
        }
        // Progress reports change records often; one frame a second is plenty for this page.
        const schedule = () => {
          if (timer === null) timer = setTimeout(push, 1_000)
        }
        // Only poll for changes while somebody has the job page open. The
        // ledger sends its revision, so unchanged tables need no transfer.
        const poll = setInterval(() => {
          if (!client.view().configured) return
          void team.refresh().catch(() => { if (!response.writableEnded) response.end() })
        }, 5_000)
        poll.unref?.()
        const offs = [store.subscribe(schedule), ledger.subscribe(schedule), () => clearInterval(poll)]
        return stream(response, push, () => {
          if (timer !== null) clearTimeout(timer)
          offs.forEach(off => off())
        })
      },
    }),

    route('/servers', {
      GET: async request => {
        const params = query(request)
        const snapshot = await servers.read({ force: params.get('force') === '1', at: params.get('at') || undefined, until: params.get('until') || undefined })
        return { ...snapshot, routerSessions: servers.environment.sessions() }
      },
      POST: async request => {
        const body = await readJson(request)
        const connectionId = required(body.connectionId, 'connectionId')
        switch (body.action) {
          case 'claim': return servers.claim({ source: 'manual', connectionId, resources: body.resources, purpose: body.purpose, confirmIds: body.confirmIds })
          case 'release': return servers.release({ id: body.id, connectionId })
          case 'history': return servers.history(body)
          case 'hide': return servers.setHidden(body)
          case 'layout': return servers.layout(body)
          default: return servers.environment.page(body)
        }
      },
    }),

    route('/pr-timeline', {
      POST: async request => prTimeline(await readJson(request)),
    }),

    /**
     * 作业页的「夜航」：设置、今晚的计划和过去几晚。POST 改团队的夜航设置、同意在执行机上运行 PR 查询命令、
     * 试运行一条 PR 查询命令；按团队的命令查两个结果的代码之间合入了哪些 PR；加作业（到进行中的夜航，没有就到下一次）、改下一次夜航（作业、机器、时间）、现在生成；
     * 或对进行中的夜航做一件事：记下一处调整（去掉或加上一个作业、改测哪些、改机器）、把记下的调整一次交给 Router、撤销调整、确认、现在开始、请求提前结束、放弃。
     */
    route('/nightly', {
      GET: () => nightly.read(),
      POST: async request => {
        const body = await readJson(request)
        if (body.connectionId !== undefined && body.connectionId !== client.view().connectionId) throw fail('identity-changed', '团队已更改，请重新打开作业单')
        if (body.shared !== undefined) {
          return nightly.setShared(body.shared)
        }
        if (body.approve !== undefined) return nightly.approve(String(body.approve))
        if (body.action === 'repositories') return nightly.readRepositories()
        if (body.action === 'set-repositories') return nightly.setRepositories(body)
        if (body.action === 'try') return nightly.tryPrs(body.command, body.repos, body.timeout)
        if (body.action === 'prs-between') return nightly.prsBetween(body)
        if (body.action === 'analyze') return nightly.analyze()
        if (body.action === 'cancel-analysis') return nightly.cancelAnalysis(body.sessionId)
        if (body.action === 'prepare') return nightly.prepare(Array.isArray(body.machines) ? body.machines : undefined, body.machineCards, body.orders)
        if (body.action === 'add') return nightly.add(body.jobs ?? [])
        if (body.action === 'submit-order') return nightly.changeOrder('submit', body)
        if (body.action === 'edit-order') return nightly.changeOrder('update', body)
        if (body.action === 'retract-order') return nightly.changeOrder('retract', body)
        if (body.action === 'append-orders') return nightly.appendOrders(body.orders, body.sessionId, body.approveRunning === true)
        if (body.action === 'pending') return nightly.setPending(body)
        if (body.action === 'adjust') return nightly.adjust(body.machines !== undefined || body.machineCards !== undefined ? { machines: body.machines, machineCards: body.machineCards } : body.order !== undefined ? { order: body.order } : { job: required(body.job, 'job'), change: String(body.change ?? ''), scope: body.scope ?? null })
        if (body.action === 'submit') return nightly.submit()
        if (body.action === 'discard') return nightly.discard()
        if (body.action === 'confirm') return nightly.confirm(String(body.planId ?? ''))
        if (body.action === 'start') return nightly.start()
        if (body.action === 'early-finish') return nightly.earlyFinish()
        if (body.action === 'abandon') return nightly.abandon()
        throw fail('invalid-request', `未知操作 ${body.action}`)
      },
    }),

    route('/team', {
      POST: async request => {
        const { action, ...args } = await readJson(request)
        if (action === 'configure') return team.configure(args)
        if (action !== 'list') throw fail('invalid-request', '未知的成员操作')
        return client.call('members', action, args)
      },
    }),

    route('/knowledge', {
      GET: async request => {
        // The connection form must remain usable even when the server is unavailable.
        const empty = () => ({ entries: [], team: client.view(), personal: personal.view([]) })
        if (!client.view().configured) return empty()
        try {
          const [entries, usage, identity] = await Promise.all([
            knowledge.list({ query: query(request).get('q') ?? '' }), knowledge.usage(), client.check(),
          ])
          return { entries, team: identity, personal: personal.view(usage) }
        } catch (error) {
          return { ...empty(), error: error.message }
        }
      },
      POST: async request => knowledge.change(await readJson(request)),
    }),

    /** 个人配置：知识库里 {个人:名称} 的本机值；POST 给全部的值（没给的、空的清掉），只存在本机。 */
    route('/knowledge/personal', {
      GET: async () => personal.view(await knowledge.usage()),
      POST: async request => {
        const body = await readJson(request)
        await knowledge.refill(() => personal.set(body.values))
        return personal.view(await knowledge.usage())
      },
    }),

    route('/knowledge/links', {
      GET: request => knowledge.links(required(query(request).get('id'), 'id')),
    }),

    route('/knowledge/ask', {
      POST: async request => service.askKnowledge(await readJson(request)),
    }),

    route('/knowledge/entry', {
      GET: request => knowledge.page(required(query(request).get('id'), 'id'), query(request).get('version') || undefined),
    }),

    route('/action', {
      POST: async request => {
        const body = await readJson(request)
        const action = ACTIONS[body.action]
        if (!action) throw fail('invalid-request', `未知操作 ${body.action}`)
        return action(required(body.sessionId, 'sessionId'), body)
      },
    }),

    /** Pushes the full panel view whenever this Session's record changes. */
    route('/stream', {
      GET: (request, response) => {
        const sessionId = required(query(request).get('sessionId'), 'sessionId')
        response.statusCode = 200
        response.setHeader('content-type', 'text/event-stream; charset=utf-8')
        response.setHeader('cache-control', 'no-store')
        response.setHeader('connection', 'keep-alive')
        response.setHeader('x-accel-buffering', 'no')
        response.flushHeaders?.()
        let timer = null
        const push = () => {
          timer = null
          if (!response.writableEnded) response.write(`data: ${JSON.stringify(service.view(sessionId))}\n\n`)
        }
        // Coalesce bursts (a report plus its notification) into one frame.
        const off = store.subscribe(changed => {
          if (changed === sessionId && timer === null) timer = setTimeout(push, 30)
        })
        return stream(response, push, () => {
          if (timer !== null) clearTimeout(timer)
          off()
        })
      },
    }),
  ]
}
