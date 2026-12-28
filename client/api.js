import React from 'react'

const ROOT = '/api/nightshift'
const pending = new Map()
export const hasPendingWrite = () => [...pending.values()].includes('POST')
// Only the confirming tab may discard drafts, and only after this target mounts.
let allowReloadUntil = 0
export const allowTeamReload = () => { allowReloadUntil = Date.now() + 15_000 }
export const teamReloadAllowed = () => Date.now() < allowReloadUntil
export function abortRequests() {
  for (const controller of pending.keys()) controller.abort()
  pending.clear()
}

export async function request(path, { method = 'GET', body } = {}) {
  const controller = new AbortController()
  pending.set(controller, method)
  const timer = window.setTimeout(() => controller.abort(), method === 'POST' ? 30_000 : 15_000)
  try {
    const response = await fetch(`${ROOT}${path}`, {
      method,
      credentials: 'same-origin',
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok || payload?.ok !== true) throw new Error(payload?.error || `请求失败（HTTP ${response.status}）`)
    return payload.data
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(method === 'POST' ? '请求超时，结果未知，请稍后查看' : '读取超时')
    throw error
  } finally {
    pending.delete(controller)
    window.clearTimeout(timer)
  }
}

export const stateUrl = sessionId => `/state?sessionId=${encodeURIComponent(sessionId)}`

/**
 * The panel's live view of one Session. The Host pushes the whole view over
 * SSE on every change; if the stream fails it polls instead. Nothing runs
 * while the panel is hidden.
 */
export function useNightshift(sessionId, visible) {
  const [view, setViewState] = React.useState(null)
  const [loadError, setLoadError] = React.useState(null)
  const [pending, setPending] = React.useState(null)
  const [actionError, setActionError] = React.useState(null)
  const sessionRef = React.useRef(sessionId)
  sessionRef.current = sessionId

  // Never let an older payload replace a newer one.
  const setView = React.useCallback((next) => {
    if (!next || next.sessionId !== sessionRef.current) return
    setViewState(previous => (previous && previous.sessionId === next.sessionId && previous.updatedAt > next.updatedAt ? previous : next))
  }, [])

  React.useEffect(() => {
    setViewState(null)
    setLoadError(null)
    setActionError(null)
    setPending(null)
  }, [sessionId])

  React.useEffect(() => {
    if (!sessionId || !visible) return undefined
    let disposed = false
    let poll = null
    let source = null
    const load = () => request(stateUrl(sessionId))
      .then(data => { if (!disposed) { setView(data); setLoadError(null) } })
      .catch(error => { if (!disposed) setLoadError(error.message) })
    const startPolling = () => {
      if (poll === null) poll = window.setInterval(load, 5_000)
    }
    const stopPolling = () => {
      if (poll !== null) window.clearInterval(poll)
      poll = null
    }
    if (typeof window.EventSource === 'function') {
      source = new window.EventSource(`${ROOT}/stream?sessionId=${encodeURIComponent(sessionId)}`, { withCredentials: true })
      source.onopen = () => stopPolling()
      source.onmessage = (event) => {
        try {
          setView(JSON.parse(event.data))
          setLoadError(null)
        } catch {
          /* ignore a malformed frame */
        }
      }
      source.onerror = () => {
        void load()
        startPolling()
      }
    } else {
      void load()
      startPolling()
    }
    return () => {
      disposed = true
      stopPolling()
      source?.close()
    }
  }, [sessionId, visible, setView])

  const act = React.useCallback(async (action, extra = {}) => {
    if (!sessionId) return null
    setPending(action)
    setActionError(null)
    try {
      const data = await request('/action', { method: 'POST', body: { ...extra, action, sessionId } })
      setView(data)
      return data
    } catch (error) {
      if (sessionRef.current === sessionId) setActionError(error.message)
      return null
    } finally {
      if (sessionRef.current === sessionId) setPending(null)
    }
  }, [sessionId, setView])

  return { view, loadError, pending, act, actionError, clearActionError: () => setActionError(null) }
}

/** Whether a DSH Session is generating right now: 'running' | 'idle' | 'unknown'. */
export function useSessionActivity(services, sessionId) {
  const list = sessionId ? services?.sessions?.()?.list ?? null : null
  const subscribe = React.useCallback(listener => (typeof list?.subscribe === 'function' ? list.subscribe(listener) : () => {}), [list])
  const read = React.useCallback(() => {
    try {
      const row = list?.getSnapshot?.()?.byId?.[sessionId]
      return row ? (row.running === true ? 'running' : 'idle') : 'unknown'
    } catch {
      return 'unknown'
    }
  }, [list, sessionId])
  return React.useSyncExternalStore(subscribe, read, read)
}
