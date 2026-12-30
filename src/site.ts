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

export const siteTimeouts = {
  getSteamId: 1800,
  getStoreCountry: 1800,
  getRateAccountData: 35_000,
  getFriends: 10_000,
  openTopup: 12_000,
}
export type SiteMethod = keyof typeof siteTimeouts

type SteamApi = {
  getCurrentUser(): { steamId: string; accountName: string; personaName?: string } | null
  getCurrentUserAsync(timeout: number): Promise<NonNullable<ReturnType<SteamApi['getCurrentUser']>>>
  getStoreCountry(): Promise<string | undefined>
  getStoreCurrency(): Promise<string | undefined>
  getAccountLevel(): Promise<number | undefined>
  getAccountCreatedAt(): Promise<number | undefined>
  getAvatarUrl(): Promise<string | null>
  getParentalState(): Promise<{ locked: boolean } | undefined>
  getOwnedGames(options: { includePrices: boolean; includeTags: boolean }): Promise<{
    ready: boolean
    currency?: string
    games: {
      appid: number
      name: string
      appType?: string
      playtimeForeverMinutes: number
      price?: { finalMinor: number }
      tags?: number[]
    }[]
  }>
  getInventory(): Promise<{
    partial: boolean
    items: { appid: number; marketHashName?: string; amount: number }[]
  }>
}

// Serialized into the trusted main window as a local framework plugin.
export function installSteamSiteApi(
  name: string,
  friendsName: string,
  topupName: string,
  { sb: { steam }, signal }: { sb: { steam: SteamApi }; signal: AbortSignal },
) {
  const native = window as unknown as Record<string, (arg?: unknown) => Promise<unknown>>
  async function currentUser() {
    const user = steam.getCurrentUser() ?? (await steam.getCurrentUserAsync(1100).catch(() => null))
    return user && /^\d{17}$/.test(user.steamId) ? user : null
  }

  const methods = {
    async getSteamId() {
      return { steamId: (await currentUser())?.steamId ?? null }
    },
    async getStoreCountry(expectedId?: string) {
      const user = await currentUser()
      if (!user || (expectedId !== undefined && expectedId !== user.steamId)) return { country: null }
      const country = await steam.getStoreCountry()
      return { country: steam.getCurrentUser()?.steamId === user.steamId ? (country ?? null) : null }
    },
    async getRateAccountData() {
      const user = await currentUser()
      if (!user) throw Error('Войди в Steam')
      if ((await steam.getParentalState())?.locked) throw Error('Библиотека скрыта семейным режимом')
      const [currency, level, createdAt, avatar, library, inventory] = await Promise.all([
        steam.getStoreCurrency(),
        steam.getAccountLevel(),
        steam.getAccountCreatedAt(),
        steam.getAvatarUrl(),
        steam.getOwnedGames({ includePrices: true, includeTags: true }),
        steam.getInventory(),
      ])
      if (steam.getCurrentUser()?.steamId !== user.steamId) throw Error('Steam-аккаунт изменился')
      if (!library.ready || inventory.partial) throw Error('Steam ещё не предоставил все данные')
      return {
        account: {
          steam_id: user.steamId,
          username: user.accountName,
          persona_name: user.personaName ?? null,
          currency: currency ?? library.currency ?? null,
          level: level ?? null,
          created_at: createdAt ?? null,
          avatar_url: avatar ?? '',
        },
        library: {
          games: library.games.map((game) => ({
            appid: game.appid,
            name: game.name,
            app_type: game.appType,
            playtime_forever_minutes: game.playtimeForeverMinutes,
            price: game.price?.finalMinor ?? null,
            tags: game.tags?.slice(0, 50) ?? null,
          })),
        },
        inventory: {
          items: inventory.items
            .filter((item) => item.marketHashName)
            .map((item) => ({
              appid: item.appid,
              market_hash_name: item.marketHashName,
              amount: item.amount,
            })),
        },
      }
    },
    async getFriends() {
      const user = await currentUser()
      if (!user) return { ready: false, friends: [] }
      const result = (await native[friendsName]({ op: 'list' })) as {
        ready: boolean
        friends: { account_id: number; persona_name?: string; avatar_url?: string }[]
      }
      if (steam.getCurrentUser()?.steamId !== user.steamId) return { ready: false, friends: [] }
      return {
        ready: result.ready,
        friends: result.friends.map(({ account_id, persona_name, avatar_url }) => ({
          account_id,
          persona_name,
          avatar_url,
        })),
      }
    },
    openTopup: (amount?: number) => native[topupName](amount),
  }

  Object.defineProperty(window, name, {
    configurable: true,
    value: (method: SiteMethod, arg?: string | number) => {
      if (signal.aborted || !Object.hasOwn(methods, method)) throw Error('Команда недоступна')
      if (method === 'openTopup') return methods.openTopup(typeof arg === 'number' ? arg : undefined)
      return methods[method](typeof arg === 'string' ? arg : undefined)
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
) {
  const page = window as unknown as Record<string, unknown>
  if (location.origin !== origin || window !== window.top || page.SteamBooster) return false
  const send = (page.__sb_native as (payload: string) => void).bind(window)
  const pending = new Map<number, (ok: boolean, value: unknown) => void>()
  let sequence = 0
  let closed = false
  function call(method: SiteMethod, args?: { expectedId?: string; amount?: number }) {
    if (closed || pending.size >= 8) return Promise.reject(Error('SteamBooster недоступен'))
    return new Promise((resolve, reject) => {
      const id = ++sequence
      const finish = (ok: boolean, value: unknown) => {
        pending.delete(id)
        clearTimeout(timer)
        if (ok) resolve(value)
        else reject(Error(String(value)))
      }
      const timer = setTimeout(() => finish(false, 'Steam не ответил вовремя'), timeouts[method] + 250)
      pending.set(id, finish)
      try {
        send(JSON.stringify({ token, id, method, ...args }))
      } catch {
        finish(false, 'SteamBooster недоступен')
      }
    })
  }
  const api = Object.freeze({
    isSteamBooster: true,
    setupId,
    getSteamId: () => call('getSteamId'),
    getStoreCountry: (steamId?: string) => call('getStoreCountry', { expectedId: steamId }),
    getRateAccountData: () => call('getRateAccountData'),
    getFriends: () => call('getFriends'),
    openTopup: (amount?: number) =>
      navigator.userActivation?.isActive &&
      (amount === undefined || (Number.isSafeInteger(amount) && amount > 0))
        ? call('openTopup', { amount }).catch(() => ({ ok: false }))
        : Promise.resolve({ ok: false }),
  })
  Object.defineProperty(window, 'SteamBooster', { configurable: true, value: api })
  Object.defineProperty(window, resolver, {
    configurable: true,
    value: (id: number | null, ok: boolean, value: unknown) => {
      if (id !== null) return pending.get(id)?.(ok, value)
      closed = true
      if (page.SteamBooster === api) Reflect.deleteProperty(window, 'SteamBooster')
      Reflect.deleteProperty(window, resolver)
      for (const finish of pending.values()) finish(false, 'SteamBooster отключён')
      window.dispatchEvent(new Event('sb:embed'))
    },
  })
  window.dispatchEvent(new Event('sb:embed'))
  return true
}
