import { abortRequests, hasPendingWrite, request, stateUrl } from './api.js'
import { hasEnvironmentDraft } from './EnvironmentRules.jsx'
import { NightshiftBadge } from './Badge.jsx'
import { NightshiftGlyph, NightshiftOverview } from './Overview.jsx'
import { NightshiftPanel } from './Panel.jsx'
import { followNightshiftSessions } from './session-order.js'

const TAB_ID = 'dsh-nightshift'
/** The left Sidebar row id and the main panel key must match: that is the shell's link. */
const PANEL_ID = 'nightshift'
const TAB_KIND = 'nightshift'
const TITLE = '夜班'
const COMMAND = 'nightshift'

function warn(...args) {
  try {
    console.warn('[dsh-nightshift]', ...args)
  } catch {
    /* no console */
  }
}

function mountedSession(right) {
  try {
    return right?.mounted?.getSnapshot?.()
  } catch {
    return undefined
  }
}

const revealing = new Map()

/**
 * Open the panel after `/nightshift`, but only while that Session is still the
 * one on screen and the Host says it is in Router mode.
 */
function reveal(scope, sessionId) {
  if (revealing.has(sessionId)) return revealing.get(sessionId)
  const run = (async () => {
    const right = scope.get('sidebarRight')
    if (typeof right?.openTab !== 'function' || mountedSession(right) !== sessionId) return
    const view = await request(stateUrl(sessionId)).catch(error => warn('读取状态失败', error))
    if (view?.entered !== true || mountedSession(right) !== sessionId) return
    try {
      right.openTab(TAB_KIND, {})
    } catch (error) {
      warn('打开面板失败', error)
    }
  })().finally(() => revealing.delete(sessionId))
  revealing.set(sessionId, run)
  return run
}

function guarded(label, register) {
  try {
    const dispose = register()
    return () => {
      try {
        dispose?.()
      } catch (error) {
        warn(`${label}释放失败`, error)
      }
    }
  } catch (error) {
    warn(`${label}注册失败`, error)
    return undefined
  }
}

export default {
  inject: ['slots'],
  // The release shell checks again after import, just before tearing down
  // this fiber. Environment drafts can outlive their mounted page.
  editing() {
    return hasPendingWrite() || hasEnvironmentDraft() || Boolean(document.querySelector(
      '[data-nw-draft], .nw-editor, .nw-edit-dialog, .nw-order-editor, .nw-night-settings, .nw-map-frame.editing, .nw-input:focus',
    ))
  },
  apply(ctx) {
    ctx.effect(() => abortRequests, 'nightshift: pending browser requests')
    ctx.inject(['workspaces', 'uiWorkspace'], scope => guarded('新会话排序', () => followNightshiftSessions(scope)))
    // A sidebar reference can open the main page before it has mounted.
    let pendingReference = null
    let referenceListener = null
    const services = {
      sessions: () => ctx.get('sessions'),
      openSession: sessionId => {
        try {
          ctx.get('uiWorkspace')?.openSession?.(sessionId)
        } catch (error) {
          warn('打开会话失败', error)
        }
      },
      openReference: (...args) => {
        pendingReference = args
        services.openOverview()
        referenceListener?.()
      },
      listenReferences: listener => {
        const consume = () => {
          if (!pendingReference) return
          const args = pendingReference
          pendingReference = null
          listener(...args)
        }
        referenceListener = consume
        consume()
        return () => { if (referenceListener === consume) referenceListener = null }
      },
      /** Show the shared page in the main column. */
      openOverview: () => {
        try {
          ctx.get('layout')?.selectPanel?.(PANEL_ID)
        } catch (error) {
          warn('打开夜班页面失败', error)
        }
      },
      /**
       * Open a Worker's conversation in the right Sidebar, in its own pane when
       * there is room — the same address and options DSH's own subagent catalog
       * uses. Null when this DSH build has no Sidebar navigation.
       */
      openWorker: () => {
        const right = ctx.get('sidebarRight')
        if (typeof right?.openResource !== 'function') return null
        return (parentSessionId, childSessionId) => {
          const query = new URLSearchParams({ parent: parentSessionId, mode: 'continuable' })
          right.openResource(`dsh-resource://subagentchat/session/${encodeURIComponent(childSessionId)}?${query}`, {
            kind: 'subagentchat',
            preferNewPane: true,
          })
        }
      },
    }

    ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: TAB_ID,
      inject: sessionId => ({ sessionId, services }),
    }, NightshiftPanel)), 'nightshift: sidebar body')

    // The composer chip, beside DSH's own 计划 chip: enters Router mode, or shows it.
    const openPanel = () => {
      try {
        ctx.get('sidebarRight')?.openTab?.(TAB_KIND, {})
      } catch (error) {
        warn('打开面板失败', error)
      }
    }
    ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
      name: 'conversation.input.left',
      id: TAB_ID,
      order: 0,
      inject: sessionId => ({ sessionId, openPanel }),
    }, NightshiftBadge)), 'nightshift: composer chip')

    // The shared page: a left Sidebar row that opens it in the main column.
    ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      inject: () => ({
        sessions: services.sessions(),
        openSession: services.openSession,
        listenReferences: services.listenReferences,
      }),
    }, NightshiftOverview)), 'nightshift: overview page')
    ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: 80,
      label: () => TITLE,
    }, NightshiftGlyph)), 'nightshift: overview entry')

    ctx.inject(['sidebarRightTabs'], scope => guarded('右侧栏页面', () => scope.get('sidebarRightTabs').register({
      id: TAB_ID,
      kind: TAB_KIND,
      keepMounted: true,
      priority: 'extension',
      title: () => TITLE,
      guide: [{ id: TAB_KIND, order: 60, title: () => TITLE, description: () => '计划、任务进度与验收结果' }],
    })))

    // Bare `/nightshift` from the command picker runs through this action, which
    // does not emit `command/executed`, so it reveals the panel itself.
    ctx.inject(['commandUi', 'remote', 'remote.commands', 'sidebarRight', 'sessions'], scope => guarded('命令装饰', () => scope.get('commandUi').decorate({
      name: COMMAND,
      available: session => typeof session?.sessionId === 'string' && session.sessionId !== '',
      ui: {
        kind: 'action',
        run: session => {
          void (async () => {
            try {
              const result = await scope.get('remote').commands.execute(session.sessionId, `/${COMMAND}`, [])
              if (result?.ok !== true) return warn('执行 /nightshift 失败', result?.error)
            } catch (error) {
              return warn('执行 /nightshift 失败', error)
            }
            await reveal(scope, session.sessionId)
          })()
        },
      },
    })))

    ctx.effect(() => ctx.on('command/executed', (sessionId, name) => {
      if (name === COMMAND && typeof sessionId === 'string' && sessionId) void reveal(ctx, sessionId)
    }), 'nightshift: command reveal')
  },
}
