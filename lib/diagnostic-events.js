import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { fail } from './model.js'

// The plugin may be linked from a separate checkout. Resolve against the host
// entry point, not the plugin's dependencies or the session storage version.
let runtimeVersion
async function version() {
  try {
    const entry = createRequire(process.argv[1]).resolve('@deepseek-ai/dsh-app-boot')
    runtimeVersion ??= import(pathToFileURL(entry).href).then(host => host.getDshRuntimeVersion())
    return await runtimeVersion
  } catch { return null }
}

/** Server-only: the caller authorizes the Router/Worker pair and projects safe fields before returning anything. */
export async function readDiagnosticEvents(ctx, sessionId, parentSessionId = null) {
  const address = parentSessionId
    ? { kind: 'subagent', parentSessionId, childSessionId: sessionId, mode: 'unknown' }
    : { kind: 'session', sessionId }
  const controller = ctx?.sessionController
  if (typeof controller?.events !== 'function') throw fail('unavailable', '当前宿主不支持只读会话事件')

  // Passive history works for cold sessions too. Keep the initial inclusive cut across
  // backwards pages, even if a live Worker appends events while we read its history.
  const signal = new AbortController().signal
  const request = { address, maxMessages: 500 }
  const events = []
  try {
    for (;;) {
      const page = await controller.events(request, signal)
      request.throughSeq ??= page.cursor
      let before = request.beforeSeq ?? request.throughSeq + 1
      for (let i = page.records.length - 1; i >= 0; i--) {
        const { event } = page.records[i]
        if (event.seq !== --before) throw new Error('Incomplete session history')
        events.push(event)
      }
      if (!page.hasMore && before === 0) break
      if (!page.hasMore || !page.records.length || before <= 0) throw new Error('Invalid history cursor')
      request.beforeSeq = before
    }
  } catch {
    // Never forward backend errors: they can contain local paths or message content.
    throw fail('unavailable', '无法完整读取会话事件，可能已删除、尚未迁移或当前宿主不支持')
  }
  return { events: events.reverse(), version: await version() }
}
