import { Page, targets } from './cdp'

export const targetId = /^[a-f0-9-]{8,64}$/i

export async function renameTab(args: unknown) {
  const { url, title, priorTargetIds } = (args ?? {}) as Record<string, unknown>
  if (
    typeof url !== 'string' ||
    url.length > 2048 ||
    typeof title !== 'string' ||
    !title.trim() ||
    title.length > 200 ||
    /[\x00-\x1f]/.test(title) ||
    !Array.isArray(priorTargetIds) ||
    priorTargetIds.length > 256 ||
    !priorTargetIds.every((id) => typeof id === 'string' && targetId.test(id))
  )
    return { ok: false }
  const destination = URL.parse(url)
  if (
    !destination ||
    destination.protocol !== 'https:' ||
    destination.username ||
    destination.password
  ) {
    return { ok: false }
  }
  const prior = new Set(priorTargetIds)
  const deadline = Date.now() + 4200
  while (Date.now() < deadline) {
    const candidates = (await targets()).filter(
      (t) => t.type === 'page' && !prior.has(t.id) && t.url === destination.href,
    )
    if (candidates.length > 1) return { ok: false }
    if (candidates.length === 1) {
      const page = new Page(candidates[0])
      try {
        await page.open()
        const renamed = await page.evaluate(`(() => {
          if (window !== window.top || location.href !== ${JSON.stringify(destination.href)} || !document.head) return false;
          document.title = ${JSON.stringify(title)};
          return true;
        })()`)
        if (renamed) return { ok: true }
      } catch {
        // A tab can still be navigating while it appears in the target list.
      } finally {
        page.close()
      }
    }
    await Bun.sleep(200)
  }
  return { ok: false }
}

// Runs in SharedJSContext. Follow the active Steam browser request, including
// tab changes that do not trigger a new web-page request.
export function installTitleController(name: string) {
  const root = window as any
  const channel = new BroadcastChannel('sb_cmd')
  let titles = new Map<number, string>()
  let current: Window | undefined
  let original = ''
  let last: string | undefined
  const restore = () => {
    if (current && !current.closed && last && current.document.title === last)
      current.document.title = original
    current = undefined
    last = undefined
  }
  function apply(request?: { title: string; geometry: { x: number; y: number; w: number; h: number } }) {
    const store = root.MainWindowBrowserManager?.m_tabbedBrowserStore
    const id = store?.m_nActiveWebpageRequestID
    const title = titles.get(id)
    const popups = root.g_PopupManager?.m_mapPopups
    const win: Window | undefined =
      popups?.get('TabbedPopupBrowser_uid0')?.m_popup ?? popups?.get('TabbedPopupBrowser')?.m_popup
    if (
      !win ||
      win.closed ||
      !title ||
      !store?.m_rgWebPageRequests?.some((r: any) => r.requestid === id)
    ) {
      restore()
      return { ok: false }
    }
    if (request) {
      const g = request.geometry
      if (
        request.title !== title ||
        !g ||
        g.w !== win.outerWidth ||
        g.h !== win.outerHeight ||
        g.x !== win.screenX ||
        g.y !== win.screenY
      )
        return { ok: false }
    }
    if (win !== current) {
      restore()
      current = win
      original = win.document.title
    }
    if (win.document.title !== title) win.document.title = title
    last = title
    return { ok: win.document.title === title }
  }
  channel.onmessage = ({ data }) => {
    if (data?.kind !== 'external-window-state' || !Array.isArray(data.ourRequestIds)) return
    titles = new Map()
    for (const entry of data.ourRequestIds) {
      if (
        Number.isSafeInteger(entry?.reqId) &&
        typeof entry.title === 'string' &&
        entry.title.trim() &&
        entry.title.length <= 200 &&
        !/[\x00-\x1f]/.test(entry.title)
      )
        titles.set(entry.reqId, entry.title)
    }
    apply()
  }
  const timer = setInterval(() => {
    if (titles.size || current) apply()
  }, 350)
  const teardown = root.__sb_relay_teardown
  root.__sb_relay_teardown = () => {
    clearInterval(timer)
    channel.close()
    restore()
    delete root[name]
    root.__sb_relay_teardown = teardown
    teardown?.()
  }
  Object.defineProperty(root, name, { configurable: true, value: apply })
  channel.postMessage({ kind: 'external-window-state-request' })
}
