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
