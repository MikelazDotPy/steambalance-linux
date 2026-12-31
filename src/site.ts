import type { Permissions } from './permissions'
import type { Plugin } from './update'

export const siteOrigin = 'https://steambalance.cc'
export const sitePlugin: Plugin = {
  id: 'linux-site-bridge',
  version: '1.0.0',
  apiVersion: 1,
  contextKinds: ['main'],
  urlPatterns: [],
  grantedCapabilities: ['steam'],
}

export const delegateNames = [
  'friendsData',
  'rateAccountData',
  'keysActivate',
  'keysPurchase',
  'topupOpen',
  'tradeAutoAccept',
] as const
export type Delegates = Record<(typeof delegateNames)[number], string>
export const siteTimeouts = {
  getSteamId: 1800,
  getStoreCountry: 1800,
  getRateAccountData: 40_000,
  getFriends: 40_000,
  getFriendData: 40_000,
  openTopup: 12_000,
  openFriendChat: 4500,
  getTradeAutoAccept: 12_000,
  setTradeAutoAccept: 12_000,
  purchaseKey: 32_000,
  activateKey: 40_000,
}
export type SiteMethod = keyof typeof siteTimeouts
export type SiteCall = {
  method: SiteMethod
  expectedId?: string
  amount?: number
  itemId?: number
  gameName?: string
  productKey?: string
  enabled?: boolean
  steamId?: string
  text?: string
}

// Also serialized into the website. Validate again in the loader before crossing into Steam.
export function validSiteCall(call: SiteCall) {
  const id = (v: unknown) => typeof v === 'string' && /^\d{17}$/.test(v)
  const { method, expectedId, amount, itemId, gameName, productKey, enabled, steamId, text } = call
  switch (method) {
    case 'getSteamId':
    case 'getFriends':
    case 'getRateAccountData':
    case 'getTradeAutoAccept':
      return true
    case 'getStoreCountry':
      return expectedId === undefined || id(expectedId)
    case 'getFriendData':
      return id(steamId)
    case 'openFriendChat':
      return (
        id(steamId) &&
        typeof text === 'string' &&
        !!text.trim() &&
        text.length <= 5000 &&
        !/[\x00-\x08\x0b-\x1f]/.test(text)
      )
    case 'openTopup':
      return (
        amount === undefined || (typeof amount === 'number' && Number.isFinite(amount) && amount >= 1)
      )
    case 'setTradeAutoAccept':
      return typeof enabled === 'boolean'
    case 'purchaseKey':
      return (
        typeof itemId === 'number' &&
        Number.isSafeInteger(itemId) &&
        itemId > 0 &&
        (gameName === undefined ||
          (typeof gameName === 'string' && gameName.length <= 150 && !/[\x00-\x1f]/.test(gameName)))
      )
    case 'activateKey':
      return typeof productKey === 'string' && /^[a-zA-Z0-9-]{1,256}$/.test(productKey)
    default:
      return false
  }
}

type SteamApi = {
  getCurrentUser(): { steamId: string } | null
  getCurrentUserAsync(timeout: number): Promise<NonNullable<ReturnType<SteamApi['getCurrentUser']>>>
  getStoreCountry(): Promise<string | undefined>
}

// Serialized into the trusted main window. Keep authentication, collection, pricing,
// Family View and checkout logic inside the versioned framework.
export function installSteamSiteApi(
  name: string,
  delegates: Delegates,
  data: Permissions['data'],
  allowed: Permissions['site'],
  { sb: { steam }, signal }: { sb: { steam: SteamApi }; signal: AbortSignal },
) {
  const native = window as unknown as Record<string, (...args: unknown[]) => Promise<any>>
  async function currentUser() {
    const user = steam.getCurrentUser() ?? (await steam.getCurrentUserAsync(1100).catch(() => null))
    return user && /^\d{17}$/.test(user.steamId) ? user : null
  }
  async function run(method: SiteMethod, call: SiteCall, account?: string) {
    const user = await currentUser()
    if (method === 'getSteamId') return { steamId: user?.steamId ?? null }
    if (method === 'getStoreCountry') {
      if (!user || (call.expectedId !== undefined && call.expectedId !== user.steamId))
        return { country: null }
      const country = await steam.getStoreCountry()
      return { country: steam.getCurrentUser()?.steamId === user.steamId ? (country ?? null) : null }
    }
    if (method === 'openTopup') return native[delegates.topupOpen](call.amount)
    if (!user || (account !== undefined && user.steamId !== account) || signal.aborted)
      throw Error('sb_user_unavailable')
    const check = () => {
      if (signal.aborted || steam.getCurrentUser()?.steamId !== user.steamId)
        throw Error('sb_user_unavailable')
    }
    check()
    switch (method) {
      case 'getRateAccountData': {
        const result = await native[delegates.rateAccountData]()
        check()
        const { account, library, inventory } = result
        if (account.steam_id !== user.steamId) throw Error('sb_user_unavailable')
        if (account.family_view_locked) throw Error('sb_family_view_locked')
        if (!data.partialResults && (!library.ready || inventory.partial))
          throw Error('sb_collection_timeout')
        // Keep the upstream wire format, including new fields. Redact only
        // locally disabled groups without mutating the framework's objects.
        const profile = { ...account }
        if (!data.email) {
          delete profile.email
          delete profile.email_validated
        }
        if (!data.wallet) {
          delete profile.wallet_balance
          delete profile.wallet_balance_formatted
        }
        if (!data.accountDetails) {
          delete profile.avatar
          delete profile.is_limited
          delete profile.family_view_locked
        }
        if (!allowed.getSteamId) {
          delete profile.steam_id
          delete profile.account_id
        }
        if (!allowed.getStoreCountry) delete profile.country
        return {
          ...result,
          account: profile,
          inventory: data.inventoryDetails
            ? inventory
            : {
                partial: inventory.partial,
                item_count: inventory.item_count,
                items: inventory.items
                  .filter((it: any) => it.market_hash_name)
                  .map(({ appid, market_hash_name, amount }: any) => ({
                    appid,
                    market_hash_name,
                    amount,
                  })),
              },
        }
      }
      case 'getFriends': {
        const result = await native[delegates.friendsData]({ op: 'list' })
        check()
        if (!data.partialResults && result.ready === false) throw Error('sb_collection_timeout')
        if (data.friendDetails) return result
        return {
          ...result,
          friends: result.friends.map(({ steam_id, account_id, persona_name, avatar_url }: any) => ({
            steam_id,
            account_id,
            persona_name,
            avatar_url,
          })),
        }
      }
      case 'getFriendData': {
        const result = await native[delegates.friendsData]({ op: 'friend', steamId: call.steamId })
        check()
        if (result.steam_id !== call.steamId) throw Error('sb_invalid_steam_id')
        return result
      }
      case 'purchaseKey':
        return native[delegates.keysPurchase](call.itemId, call.gameName)
      case 'activateKey':
        return native[delegates.keysActivate](call.productKey)
      case 'getTradeAutoAccept':
      case 'setTradeAutoAccept': {
        const result = await native[delegates.tradeAutoAccept](
          method === 'getTradeAutoAccept' ? { op: 'get' } : { op: 'set', enabled: call.enabled },
        )
        check()
        return { enabled: result.enabled }
      }
      default:
        throw Error('sb_invalid_request')
    }
  }
  if (!Object.values(delegates).every((key) => typeof native[key] === 'function'))
    throw Error('Missing framework delegates')
  Object.defineProperty(window, name, {
    configurable: true,
    value: (method: SiteMethod, call: SiteCall, account?: string) => {
      if (signal.aborted) throw Error('Команда недоступна')
      return run(method, call, account).catch((e) => {
        const code =
          /^(sb_(?:user_unavailable|family_view_locked|collection_timeout|steam_offline|invalid_request|invalid_steam_id|not_a_friend|steam_error))\b/.exec(
            String(e?.message),
          )?.[1]
        return { linuxBridgeError: code ?? 'sb_steam_error' }
      })
    },
  })
  return () => {
    Reflect.deleteProperty(window, name)
  }
}

// Serialized into the top-level SteamBalance page. No framework or Steam API is injected there.
export function installWebsiteApi(
  origin: string,
  token: string,
  resolver: string,
  setupId: string,
  timeouts: Record<SiteMethod, number>,
  valid: typeof validSiteCall,
  confirmationMs: number,
  allowed: Permissions['site'],
  requireUserGesture: boolean,
) {
  const page = window as unknown as Record<string, unknown>
  if (!allowed.enabled || location.origin !== origin || window !== window.top) return false
  // A dropped DevTools connection may leave the old facade in this document.
  const cleanupKey = Symbol.for('steambalance-linux.cleanup')
  const local = window as unknown as Record<symbol, () => void>
  if (page.SteamBooster && typeof local[cleanupKey] === 'function') local[cleanupKey]()
  if (page.SteamBooster) return false
  const send = (page.__sb_native as (payload: string) => void).bind(window)
  const pending = new Map<number, (ok: boolean, value: unknown) => void>()
  let sequence = 0
  let closed = false
  function call(method: SiteMethod, args: Omit<SiteCall, 'method'> = {}, confirmation = false) {
    if (closed || pending.size >= 8) return Promise.reject(Error('SteamBooster недоступен'))
    if (!valid({ method, ...args })) return Promise.reject(Error('sb_invalid_request'))
    return new Promise((resolve, reject) => {
      const id = ++sequence
      const finish = (ok: boolean, value: unknown) => {
        pending.delete(id)
        clearTimeout(timer)
        if (ok) resolve(value)
        else reject(Error(String(value)))
      }
      const timer = setTimeout(
        () => finish(false, 'Steam не ответил вовремя'),
        timeouts[method] + (confirmation ? confirmationMs : 0) + 250,
      )
      pending.set(id, finish)
      try {
        send(JSON.stringify({ token, id, method, ...args }))
      } catch {
        finish(false, 'SteamBooster недоступен')
      }
    })
  }
  const active = () => !requireUserGesture || navigator.userActivation?.isActive === true
  const methods = {
    getSteamId: () => call('getSteamId'),
    getStoreCountry: (steamId?: string) => call('getStoreCountry', { expectedId: steamId }),
    getRateAccountData: () => call('getRateAccountData'),
    getFriends: () => call('getFriends'),
    getFriendData: (steamId: string) => call('getFriendData', { steamId }),
    getTradeAutoAccept: () => call('getTradeAutoAccept'),
    setTradeAutoAccept: (enabled: boolean) =>
      active()
        ? call('setTradeAutoAccept', { enabled }, true)
        : Promise.reject(Error('sb_user_action_required')),
    purchaseKey: (itemId: number, gameName?: string) =>
      active()
        ? call(
            'purchaseKey',
            { itemId, gameName: typeof gameName === 'string' ? gameName.slice(0, 150) : undefined },
            true,
          ).catch(() => ({ ok: false, error: 'order-failed' }))
        : Promise.resolve({ ok: false, error: 'bad-args' }),
    activateKey: (productKey: string) =>
      active()
        ? call('activateKey', { productKey }, true)
        : Promise.reject(Error('sb_user_action_required')),
    openFriendChat: (steamId: string, text: string) =>
      active()
        ? call('openFriendChat', { steamId, text }).catch(() => ({ ok: false }))
        : Promise.resolve({ ok: false }),
    openTopup: (amount?: number | null) =>
      active()
        ? call('openTopup', { amount: amount ?? undefined }).catch(() => ({ ok: false }))
        : Promise.resolve({ ok: false }),
  } satisfies Record<SiteMethod, unknown>
  const api = Object.freeze({
    isSteamBooster: true,
    ...(allowed.setupId && { setupId }),
    ...Object.fromEntries(Object.entries(methods).filter(([method]) => allowed[method as SiteMethod])),
  })
  Object.defineProperty(window, 'SteamBooster', { configurable: true, value: api })
  Object.defineProperty(window, resolver, {
    configurable: true,
    value: (id: number | null, ok: boolean, value: unknown) => {
      if (id !== null) return pending.get(id)?.(ok, value)
      closed = true
      if (page.SteamBooster === api) Reflect.deleteProperty(window, 'SteamBooster')
      Reflect.deleteProperty(window, resolver)
      Reflect.deleteProperty(window, cleanupKey)
      for (const finish of pending.values()) finish(false, 'SteamBooster отключён')
      window.dispatchEvent(new Event('sb:embed'))
    },
  })
  Object.defineProperty(window, cleanupKey, {
    configurable: true,
    value: () => (page[resolver] as (id: null) => void)(null),
  })
  window.dispatchEvent(new Event('sb:embed'))
  return true
}
