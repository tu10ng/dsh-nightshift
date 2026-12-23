import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { get } from 'node:http'

// Only this process imports a release. A replacement gets a fresh module graph.
const { entry, updates, dir, host, port } = JSON.parse(process.argv[2])
let server, stopping = false
function send(message) {
  if (process.connected) process.send(message, error => { if (error) stop() })
}

function stop(error) {
  if (stopping) return
  stopping = true
  if (error) send({ type: 'error', message: error.message })
  if (!server) process.exit(error ? 1 : 0)
  // Close idle connections immediately, allow in-flight requests to finish. The
  // team's close callback also waits for disconnected writers and checkpoints.
  setTimeout(() => server.closeAllConnections?.(), 15_000).unref()
  server.close(failure => {
    if (failure) send({ type: 'error', message: failure.message })
    process.exit(error || failure ? 1 : 0)
  })
}
process.on('disconnect', () => stop())
const configured = Promise.withResolvers()
process.on('message', message => {
  if (message?.type === 'stop') stop()
  if (message?.type === 'routing') {
    const { members = [], preview } = message.value ?? {}
    updates.routing = { members: new Set(members), preview }
    configured.resolve()
  }
})
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop())

try {
  const { createTeamServer } = await import(pathToFileURL(entry).href)
  await configured.promise
  updates.report = value => send({ type: 'report', value })
  server = await createTeamServer({ dir, updates })
  server.on('error', stop)
  server.listen({ host, port, exclusive: true })
  await once(server, 'listening')
  const bound = server.address()
  const address = bound.address === '0.0.0.0' ? '127.0.0.1' : bound.address === '::' ? '::1' : bound.address
  // Probe only our own listener, never Node's environment-proxied global agent.
  const response = await new Promise((resolve, reject) => {
    get({ hostname: address, port: bound.port, path: '/updates/health',
      agent: false, signal: AbortSignal.timeout(5000) }, resolve).on('error', reject)
  })
  let body = ''
  for await (const chunk of response.setEncoding('utf8')) body += chunk
  if (response.statusCode !== 200 || JSON.parse(body).version !== updates.version) throw new Error('健康检查失败：服务版本或响应异常')
  if (!stopping) send({ type: 'ready', port: bound.port })
} catch (error) {
  stop(error)
}
