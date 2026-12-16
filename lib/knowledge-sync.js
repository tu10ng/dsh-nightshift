// Only server/import.js uses this adapter. The old Wiki is never written to.
export function legacyWiki({ url, apiKey, locale = 'zh' }) {
  if (!url || !apiKey?.trim()) throw new Error('旧 Wiki 配置需要 url 和 apiKey')
  const endpoint = new URL(`${url.trim().replace(/\/+$/, '')}/graphql`)
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('请提供不带账号、密码或查询参数的 Wiki URL')
  }
  async function query(text, variables) {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey.trim()}` },
      body: JSON.stringify({ query: text, variables }),
    })
    if (!response.ok) throw new Error(`旧 Wiki 返回 HTTP ${response.status}`)
    const body = await response.json()
    if (body.errors?.length || !body.data?.pages) throw new Error('旧 Wiki 查询失败，请检查地址、读取权限和版本')
    return body.data.pages
  }
  return {
    async list() {
      const { list } = await query('query($l:String!){pages{list(locale:$l,limit:5000){id path locale updatedAt}}}', { l: locale.trim() || 'zh' })
      // Wiki.js 2 has no offset for this list. Never treat a truncated listing as complete.
      if (list.length >= 5000) throw new Error('旧 Wiki 达到 5000 页查询上限，无法确认完整性')
      return list.filter(item => item.locale === (locale.trim() || 'zh') && item.path !== 'home').sort((a, b) => a.id - b.id)
    },
    async page(item) {
      const { single } = await query('query($id:Int!){pages{single(id:$id){id path title description content updatedAt authorName}}}', { id: item.id })
      if (single?.id !== item.id || single.path !== item.path || single.updatedAt !== item.updatedAt || typeof single.content !== 'string') {
        throw new Error(`旧 Wiki 页面「${item.path}」不可读或已变化`)
      }
      return { ...single, body: single.content }
    },
  }
}
