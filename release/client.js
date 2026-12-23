window.__ModuleLoader__.load({
  id: 'dsh-nightshift',
  factory(require) {
    return {
      inject: ['slots'],
      async apply(ctx) {
        const live = new URL('api/nightshift/live', document.baseURI)
        const controller = new AbortController()
        const { signal } = controller
        let current, timer
        ctx.effect(() => () => {
          controller.abort()
          clearTimeout(timer)
          // Cordis also owns the child fiber and disposes it on shell unload.
        }, 'nightshift: watch browser generation')

        function editing() {
          if (!current) return false
          // Older team releases have no guard: err on the side of preserving
          // their forms, including when the user has moved focus elsewhere.
          return current.plugin.editing?.() ?? Boolean(document.querySelector(
            '.nw-editor, .nw-edit-dialog, .nw-order-editor, .nw-night-settings, .nw-env-draft, .nw-map-frame.editing, .nw-rule-editor, .nw-rule-fields, .nw-personal, .nw input.nw-input:not([type="search"]):not([readonly])',
          ))
        }

        async function mount(plugin, generation) {
          const child = ctx.plugin(plugin)
          try {
            const fiber = await child
            if (signal.aborted) return
            // Awaiting a Cordis fiber can also settle with missing dependencies.
            if (fiber.state === 0) throw Error('夜班前端依赖尚未就绪')
            current = { plugin, generation, fiber }
          } catch (error) {
            await child.dispose()
            throw error
          }
        }

        async function sync() {
          const response = await fetch(live, { cache: 'no-store', signal })
          if (!response.ok) throw Error(`HTTP ${response.status}`)
          const { generation } = await response.json()
          if (!generation || signal.aborted || generation === current?.generation || editing()) return
          const url = new URL('api/nightshift/browser.mjs', document.baseURI)
          url.searchParams.set('generation', generation)
          // The browser memoizes even failed imports for the lifetime of the page.
          url.searchParams.set('mount', String(Date.now()))
          const previous = current
          let loaded
          try {
            loaded = await import(url.href)
            if (signal.aborted || loaded.generation !== generation || editing()) return
            const plugin = loaded.default.factory(require)
            if (typeof plugin?.apply !== 'function') throw Error('夜班前端模块格式不兼容')
            if (previous) {
              await previous.fiber.dispose()
              current = undefined
            }
            if (!signal.aborted) await mount(plugin, generation)
          } catch (error) {
            // A generation race (409) or network failure must not roll the host back.
            if (signal.aborted || (!loaded && !(error instanceof SyntaxError))) throw error
            console.error('[dsh-nightshift] 前端加载失败', error)
            try {
              if (!current && previous) await mount(previous.plugin, previous.generation)
            } finally {
              await fetch(live, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ generation, error: true }), signal,
              })
            }
          }
        }

        async function poll() {
          try { await sync() }
          catch (error) { if (!signal.aborted) console.warn('[dsh-nightshift] 稍后重试前端更新', error) }
          if (!signal.aborted) timer = setTimeout(poll, 5_000)
        }
        await poll()
      },
    }
  },
})
