window.__ModuleLoader__.load({
  id: 'dsh-nightshift',
  factory(require) {
    return {
      inject: ['slots'],
      async apply(ctx) {
        // Resolve against the Web app base, not DSH's generated combo script.
        const url = new URL('api/nightshift/browser.mjs', document.baseURI)
        // The browser memoizes even failed imports for the lifetime of the page.
        url.searchParams.set('mount', String(Date.now()))
        const { default: registration } = await import(url.href)
        return registration.factory(require).apply(ctx)
      },
    }
  },
})
