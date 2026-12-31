import { Page, targets } from './cdp'

const community = 'https://steamcommunity.com'
const tradeList = community + '/my/tradeoffers/?l=english'
const idPattern = /^[1-9][0-9]{0,19}$/
export const accountPattern = /^[0-9]{17}$/

type Item = { appid: number; market_hash_name: string; assetid: string }
type TradeResult = {
  status: 'accepted' | 'skipped' | 'failed'
  reason?: string
  needs_confirmation?: boolean
}

type TradePage = Window & {
  g_steamID?: string
  g_bConfirmPending?: boolean
  g_bTradeOffer?: boolean
  g_rgCurrentTradeStatus?: {
    me: { assets: Asset[]; currency: unknown[] }
    them: { assets: Asset[]; currency: unknown[] }
  }
  g_ulTradePartnerSteamID?: string
  UserYou?: { bReady: boolean }
  UserThem?: {
    findAsset(app: number, context: string, asset: string): { market_hash_name?: string } | null
  }
  GTradeStateManager?: {
    m_nTradeOfferID: string
    m_eTradeOfferState: number
    TRADE_OFFER_STATE_VIEW: number
    m_bCaptchaReady: boolean
    m_Recaptcha: unknown
    ConfirmTradeOffer(): {
      done(
        cb: (data: {
          tradeid?: string
          needs_mobile_confirmation?: boolean
          needs_email_confirmation?: boolean
        }) => void,
      ): { fail(cb: () => void): void }
    }
  }
  ToggleReady?(ready: boolean): void
}
type Asset = { appid: number | string; contextid: string; assetid: string; amount: number | string }

type Inspection = TradeResult | { status: 'matched' }

export function expectedItem(raw: unknown): Item | undefined {
  const item = raw as Partial<Item> | null
  if (
    !item ||
    typeof item.appid !== 'number' ||
    !Number.isSafeInteger(item.appid) ||
    item.appid <= 0 ||
    typeof item.assetid !== 'string' ||
    !idPattern.test(item.assetid) ||
    typeof item.market_hash_name !== 'string' ||
    !item.market_hash_name.trim() ||
    item.market_hash_name.length > 300
  )
    return
  return { appid: item.appid, assetid: item.assetid, market_hash_name: item.market_hash_name }
}

// Runs in the Steam Community document. Steam's own controls handle the confirmation
// and retain its cookies and challenges. No credentials enter the loader.
export async function inspectOffer(
  account: string,
  offer: string,
  expected: Item,
  accept: boolean,
): Promise<Inspection> {
  const steam = window as TradePage
  if (location.origin !== 'https://steamcommunity.com' || String(steam.g_steamID) !== account) {
    return { status: 'failed', reason: 'no_session' }
  }
  if (location.pathname !== '/tradeoffer/' + offer + '/') {
    return { status: 'skipped', reason: 'not_found' }
  }
  const state = steam.GTradeStateManager
  const items = steam.g_rgCurrentTradeStatus
  if (!state || !items || !steam.g_bTradeOffer) return { status: 'failed', reason: 'offer_unavailable' }
  if (
    String(state.m_nTradeOfferID) !== offer ||
    state.m_eTradeOfferState !== state.TRADE_OFFER_STATE_VIEW
  ) {
    return { status: 'skipped', reason: 'not_active' }
  }
  if (
    !Array.isArray(items.me?.assets) ||
    !Array.isArray(items.me?.currency) ||
    !Array.isArray(items.them?.assets) ||
    !Array.isArray(items.them?.currency) ||
    items.me.assets.length ||
    items.me.currency.length ||
    items.them.currency.length ||
    items.them.assets.length !== 1
  )
    return {
      status: 'skipped',
      reason: items.me?.assets?.length || items.me?.currency?.length ? 'gives_items' : 'item_count',
    }
  const asset = items.them.assets[0]
  if (
    String(asset.assetid) !== expected.assetid ||
    Number(asset.appid) !== expected.appid ||
    Number(asset.amount) !== 1
  ) {
    return { status: 'skipped', reason: 'item_mismatch' }
  }
  const details = steam.UserThem?.findAsset(expected.appid, asset.contextid, asset.assetid)
  if (!details) return { status: 'failed', reason: 'items_loading' }
  if (details.market_hash_name !== expected.market_hash_name)
    return { status: 'skipped', reason: 'item_mismatch' }
  const button = document.getElementById('trade_confirmbtn')
  if (!button?.getClientRects().length) return { status: 'skipped', reason: 'not_active' }
  if (!accept) return { status: 'matched' }

  if (
    !steam.ToggleReady ||
    !steam.UserYou ||
    !state.ConfirmTradeOffer ||
    !state.m_bCaptchaReady ||
    state.m_Recaptcha != null ||
    steam.g_bConfirmPending ||
    !/^[0-9]{17}$/.test(String(steam.g_ulTradePartnerSteamID))
  )
    return { status: 'failed', reason: 'manual_confirmation' }
  if (!steam.UserYou.bReady) steam.ToggleReady(true)
  if (!steam.UserYou.bReady || !button.classList.contains('active')) {
    return { status: 'failed', reason: 'manual_confirmation' }
  }
  return new Promise<TradeResult>((resolve) => {
    const submit = state.ConfirmTradeOffer()
    if (!submit?.done) return resolve({ status: 'failed', reason: 'manual_confirmation' })
    submit
      .done((data) => {
        if (data?.needs_email_confirmation || data?.needs_mobile_confirmation) {
          resolve({ status: 'accepted', needs_confirmation: true })
        } else if (data?.tradeid) resolve({ status: 'accepted' })
        else resolve({ status: 'failed', reason: 'network' })
      })
      .fail(() => resolve({ status: 'failed', reason: 'network' }))
  })
}

async function communityPage<T>(relay: Page, url: string, read: (page: Page) => Promise<T>) {
  const id = await relay.createBackgroundTarget(url)
  try {
    const deadline = Date.now() + 4600
    while (Date.now() < deadline) {
      const target = (await targets()).find((t) => t.id === id)
      if (target && URL.parse(target.url)?.origin === community) {
        const page = new Page(target)
        try {
          await page.open()
          if (
            await page.evaluate(
              `location.origin === ${JSON.stringify(community)} && document.readyState === 'complete'`,
            )
          ) {
            return await read(page)
          }
        } finally {
          page.close()
        }
      }
      await Bun.sleep(180)
    }
    throw Error('Steam Community не загрузилось')
  } finally {
    await relay.closeTarget(id).catch(() => {})
  }
}

export type TradeAccess = { relay: Page; account: string; stillEnabled: () => Promise<boolean> }

async function inspectOnPage(
  page: Page,
  account: string,
  id: string,
  item: Item,
  accept: boolean,
  stillEnabled?: () => Promise<boolean>,
): Promise<Inspection> {
  const expression =
    '(' +
    inspectOffer.toString() +
    ')(' +
    [account, id, item, accept].map((x) => JSON.stringify(x)).join(',') +
    ')'
  const deadline = Date.now() + 1500
  let result: Inspection
  do {
    if (stillEnabled && !(await stillEnabled())) return { status: 'failed', reason: 'disabled' }
    result = await page.evaluate(expression, accept ? 13_000 : 1000)
    if (result?.status !== 'failed' || result.reason !== 'items_loading') {
      return result ?? { status: 'failed', reason: 'network' }
    }
    await Bun.sleep(200)
  } while (Date.now() < deadline)
  return result
}

export async function acceptTrade(access: TradeAccess, id: string, item: Item): Promise<TradeResult> {
  try {
    return await communityPage(
      access.relay,
      community + '/tradeoffer/' + id + '/?l=english',
      async (page) => {
        const answer = await inspectOnPage(page, access.account, id, item, true, access.stillEnabled)
        return answer?.status === 'matched' ? { status: 'failed', reason: 'bad_result' } : answer
      },
    )
  } catch {
    return { status: 'failed', reason: 'network' }
  }
}

export async function findTrade(access: TradeAccess, item: Item) {
  try {
    const ids = await communityPage(access.relay, tradeList, async (page) => {
      return (await page.evaluate(`(() => {
        if (String(window.g_steamID) !== ${JSON.stringify(access.account)}) return null;
        const ids = [...document.querySelectorAll('a[href]')].map((a) => {
          const url = new URL(a.href);
          return url.origin === location.origin && /^\\/tradeoffer\\/([1-9][0-9]{0,19})\\/$/.exec(url.pathname)?.[1];
        }).filter(Boolean);
        return [...new Set(ids)].slice(0, 5);
      })()`)) as string[] | null
    })
    if (!ids) return { status: 'failed', reason: 'no_session' }
    if (!(await access.stillEnabled())) return { status: 'none' }
    const matches = await Promise.all(
      ids
        .filter((id) => idPattern.test(id))
        .map(async (id) => {
          try {
            const answer = await communityPage(
              access.relay,
              community + '/tradeoffer/' + id + '/?l=english',
              (page) => inspectOnPage(page, access.account, id, item, false),
            )
            return answer?.status === 'matched' ? id : answer?.status === 'failed' ? undefined : null
          } catch {
            return undefined
          }
        }),
    )
    const found = matches.filter(Boolean)
    if (found.length > 1) return { status: 'ambiguous' }
    if (matches.includes(undefined)) return { status: 'failed', reason: 'bad_response' }
    return found.length === 1 ? { status: 'found', tradeofferid: found[0] } : { status: 'none' }
  } catch {
    // The backend's explicit tradeofferid can still be used by the plugin.
  }
  return { status: 'failed', reason: 'network' }
}

export function validOfferID(id: unknown): id is string {
  return typeof id === 'string' && idPattern.test(id)
}
