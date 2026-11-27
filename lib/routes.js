const MAX_BODY_BYTES = 2 * 1024 * 1024
const PING_MS = 25_000

const STATUS_BY_REASON = {
  'invalid-request': 400,
  'invalid-template-id': 400,
  'not-entered': 409,
  'invalid-state': 409,
  'plan-active': 409,
  'stale-plan': 409,
  'worker-not-allowed': 409,
  'dependency-not-ready': 409,
  'unknown-task': 404,
  'unknown-history': 404,
  'ambiguous-history': 409,
  'unknown-template': 404,
  'stale-template': 409,
  'template-limit': 409,
  'session-unavailable': 503,
  internal: 500,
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
    if (size > MAX_BODY_BYTES) {
      const value = new Error('请求体过大')
      value.code = 'invalid-request'
      throw value
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch (cause) {
    const value = new Error(`请求体不是合法 JSON：${cause?.message ?? cause}`)
    value.code = 'invalid-request'
    throw value
  }
}

export function createRoutes({ service, store, ctx, logger }) {
  function fence(request, response) {
    const connection = (ctx?.root ?? ctx)?.get?.('connection') ?? ctx?.get?.('connection')
    let rejection
    try {
      rejection = connection?.requestRejection?.(request)
    } catch (cause) {
      logger?.warn?.(`dsh-nightwatch: 连接检查失败：${cause?.message ?? cause}`)
      rejection = 403
    }
    const fenced = !connection || (rejection !== undefined && rejection !== null && rejection !== false)
    if (fenced) {
      sendJson(response, typeof rejection === 'number' ? rejection : 403, { ok: false, reason: 'forbidden', error: '请求未通过宿主连接检查' })
      return false
    }
    return true
  }

  function route(path, handlers) {
    return {
      kind: 'exact', path,
      handler: async (request, response) => {
        const handler = handlers[request.method]
        if (!handler) {
          response.setHeader('allow', Object.keys(handlers).join(', '))
          sendJson(response, 405, { ok: false, reason: 'method-not-allowed', error: '不支持的请求方法' })
          return
        }
        if (!fence(request, response)) return
        try {
          const result = await handler(request, response)
          if (result !== undefined && !response.writableEnded) sendJson(response, 200, { ok: true, data: result })
        } catch (cause) {
          const reason = cause?.code ?? 'internal'
          if (reason === 'internal') logger?.warn?.(`dsh-nightwatch: ${request.method} ${request.url} 失败：${cause?.stack ?? cause}`)
          const status = STATUS_BY_REASON[reason] ?? 400
          if (!response.writableEnded) sendJson(response, status, { ok: false, reason, error: String(cause?.message ?? cause) })
        }
      },
    }
  }

  const sessionOf = body => {
    const sessionId = String(body?.sessionId ?? '').trim()
    if (!sessionId) {
      const value = new Error('sessionId 必填')
      value.code = 'invalid-request'
      throw value
    }
    return sessionId
  }

  // Read-only: opening, refreshing or streaming the panel never changes the role.
  const state = route('/api/nightwatch/state', {
    GET: request => {
      const query = new URL(request.url ?? '/', 'http://localhost').searchParams
      return service.view(sessionOf({ sessionId: query.get('sessionId') }))
    },
  })

  // Read-only: one completed plan's full reports, read on demand from the fold.
  const history = route('/api/nightwatch/history', {
    GET: request => {
      const query = new URL(request.url ?? '/', 'http://localhost').searchParams
      return service.historyEntryOf(
        sessionOf({ sessionId: query.get('sessionId') }),
        query.get('historyId'),
      )
    },
  })

  // User-only: the Router's plan confirmation is not exposed as a model tool.
  const confirm = route('/api/nightwatch/confirm', {
    POST: async request => {
      const body = await readJson(request)
      return service.confirm(sessionOf(body), String(body.planId ?? ''), body.version)
    },
  })

  const action = route('/api/nightwatch/action', {
    POST: async request => {
      const body = await readJson(request)
      const sessionId = sessionOf(body)
      if (body.action === 'enter') return service.enter(sessionId)
      if (body.action === 'exit') return service.exit(sessionId)
      if (body.action === 'start') return service.start(sessionId)
      if (body.action === 'stop') return service.stop(sessionId)
      if (body.action === 'new') return service.fresh(sessionId)
      if (body.action === 'notify') return service.retryNotice(sessionId)
      if (body.action === 'schedule') return service.scheduleDaily(sessionId, body.time)
      const value = new Error(`未知操作 ${body.action}`)
      value.code = 'invalid-request'
      throw value
    },
  })

  const stream = route('/api/nightwatch/stream', {
    GET: async (request, response) => {
      const query = new URL(request.url ?? '/', 'http://localhost').searchParams
      const sessionId = sessionOf({ sessionId: query.get('sessionId') })
      response.statusCode = 200
      response.setHeader('content-type', 'text/event-stream; charset=utf-8')
      response.setHeader('cache-control', 'no-store')
      response.setHeader('connection', 'keep-alive')
      response.setHeader('x-accel-buffering', 'no')
      response.flushHeaders?.()
      const send = frame => {
        if (!response.writableEnded) response.write(`data: ${JSON.stringify(frame)}\n\n`)
      }
      send({ frame: 'hello' })
      const off = store.subscribe(frame => {
        if (frame.sessionId === sessionId) send(frame)
      })
      // Close the GET→SSE gap: the Client always re-reads once after subscribing.
      send({ frame: 'state', sessionId })
      const ping = setInterval(() => {
        if (!response.writableEnded) response.write(': ping\n\n')
      }, PING_MS)
      ping.unref?.()
      return new Promise(resolve => {
        request.on('close', () => {
          clearInterval(ping)
          off()
          if (!response.writableEnded) response.end()
          resolve()
        })
      })
    },
  })

  return [state, history, confirm, action, stream]
}
