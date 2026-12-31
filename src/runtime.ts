import { kind, listening, Page, targets } from './cdp'
import { Host, Session } from './bridge'
import { sitePlugin } from './site'
import { home, type Build } from './update'
import { setupId } from './configs'
import type { Permissions } from './permissions'

export const inspect = `(() => {
  const button=document.getElementById('booster-checkout__booster-topup')
  const outcomes=window.__SB_PLUGINS_MANIFEST__ && window.__sb_internal?._pluginOutcomes || []
  return {
    button:!!button?.getClientRects().length,
    siteEnabled:window.__SB_PLUGINS_MANIFEST__?.linuxWebsiteEnabled!==false,
    siteReady:outcomes.some(p=>p.pluginId===${JSON.stringify(sitePlugin.id)} && p.ok),
    plugins:outcomes.filter(p=>p.pluginId!==${JSON.stringify(sitePlugin.id)}).map(p=>({id:p.pluginId,ok:p.ok}))
  }
})()`
export async function connect(host: Host, pages: Awaited<ReturnType<typeof targets>>) {
  const rank = (t: (typeof pages)[number]) => (kind(t) === 'shared' ? 0 : kind(t) === 'main' ? 1 : 2)
  for (const [id, s] of host.sessions) {
    if (s.page.closed || !pages.some((t) => t.id === id && kind(t) === s.kind)) {
      s.page.close()
      host.sessions.delete(id)
    }
  }
  let verified = false
  for (const t of pages.sort((a, b) => rank(a) - rank(b))) {
    const k = kind(t)
    if (!k || host.sessions.has(t.id) || (k === 'site' && !host.site.enabled)) continue
    if (k !== 'shared' && ![...host.sessions.values()].some((s) => s.kind === 'shared')) continue
    // Verify ownership before opening new sockets, not on every idle poll.
    if (!verified) {
      if (!listening()) return
      verified = true
    }
    const page = new Page(t)
    const s = new Session(host, page, k)
    host.sessions.set(t.id, s)
    try {
      await page.open()
      await s.install()
      console.log('Подключено:', k)
    } catch (e) {
      host.sessions.delete(t.id)
      page.close()
      console.warn('Ожидание окна', k, (e as Error).message)
    }
  }
}
export async function runHost(build: Build, signal: AbortSignal, permissions: Permissions) {
  const id = setupId(home, permissions.native.persistentSetupId ? 'persistent' : 'session')
  const host = new Host(build, undefined, id, permissions)
  let ready = false,
    misses = 0,
    since: number | undefined
  try {
    while (!signal.aborted) {
      const connected = [...host.sessions.values()].some((s) => !s.page.closed)
      if (!connected && !listening()) {
        if (++misses >= 5) break
      } else {
        try {
          const pages = await targets()
          misses = 0
          if (!since && !ready && pages.some((t) => kind(t) === 'main')) since = Date.now()
          await connect(host, pages)
          const main = [...host.sessions.values()].find((s) => s.kind === 'main')
          if (main && !ready) {
            const status = await main.page.evaluate(inspect)
            if (
              (status.button || !permissions.plugins['booster-checkout']) &&
              status.siteReady &&
              status.plugins.length === main.plugins.length &&
              status.plugins.every((p: any) => p.ok)
            ) {
              ready = true
              console.log('Готово. Запущено плагинов:', status.plugins.length)
            }
          }
        } catch (e) {
          if (!listening() && ++misses >= 5) break
          console.warn((e as Error).message)
        }
      }
      if (!ready && since && Date.now() - since > 55000)
        throw Error('Не удалось запустить плагины в Steam')
      await Bun.sleep(ready ? 1500 : 700)
    }
  } finally {
    host.stopping = true
    await Promise.allSettled([...host.sessions.values()].map((s) => s.stop()))
  }
}
