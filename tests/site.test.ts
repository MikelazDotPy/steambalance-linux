import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { installSteamSiteApi, installWebsiteApi, siteOrigin, siteTimeouts } from '../src/site'

test('Страница получает только предусмотренные команды с привязкой к окну SteamBalance', async () => {
  const requests: { id: number; method: string; token: string; amount?: number }[] = []
  const window = {
    top: null as unknown,
    dispatchEvent: () => true,
    __sb_native: (data: string) => requests.push(JSON.parse(data)),
  }
  const resolveName = 'resolveSteam'
  const args = [siteOrigin, 'fixture-token', resolveName, 'fixture-session', siteTimeouts]
  const code = '(' + installWebsiteApi.toString() + ')(...args)'
  const context = {
    window,
    location: { origin: 'https://other.example' },
    navigator: { userActivation: { isActive: false } },
    args,
    Event,
    setTimeout,
    clearTimeout,
  }

  window.top = window
  expect(runInNewContext(code, context)).toBe(false)
  context.location.origin = siteOrigin
  window.top = {}
  expect(runInNewContext(code, context)).toBe(false)
  window.top = window
  expect(runInNewContext(code, context)).toBe(true)
  const page = window as typeof window & {
    SteamBooster: { getSteamId(): Promise<unknown>; openTopup(amount?: number): Promise<unknown> }
    resolveSteam(id: number | null, ok?: boolean, result?: unknown): void
  }
  expect(await page.SteamBooster.openTopup()).toEqual({ ok: false })
  expect(requests).toHaveLength(0)
  const reply = page.SteamBooster.getSteamId()
  expect(requests).toEqual([{ id: 1, method: 'getSteamId', token: 'fixture-token' }])
  page.resolveSteam(1, true, { steamId: '76561198000000001' })
  expect(await reply).toEqual({ steamId: '76561198000000001' })
  context.navigator.userActivation.isActive = true
  expect(await page.SteamBooster.openTopup(-1)).toEqual({ ok: false })
  const popup = page.SteamBooster.openTopup(150)
  expect(requests[1]).toEqual({ id: 2, method: 'openTopup', token: 'fixture-token', amount: 150 })
  page.resolveSteam(2, true, { ok: true })
  expect(await popup).toEqual({ ok: true })
  page.resolveSteam(null)
  expect(page.SteamBooster).toBeUndefined()
})

test('Данные оценки и друзей ограничены текущим аккаунтом и нужными полями', async () => {
  const user = { steamId: '76561198000000001', accountName: 'fixture', email: 'private@example.test' }
  let locked = false
  let partial = false
  const steam = {
    getCurrentUser: () => user,
    getCurrentUserAsync: async () => user,
    getStoreCountry: async () => 'RU',
    getStoreCurrency: async () => 'RUB',
    getAccountLevel: async () => 10,
    getAccountCreatedAt: async () => 123,
    getAvatarUrl: async () => null,
    getParentalState: async () => ({ locked }),
    getOwnedGames: async () => ({
      ready: true,
      games: [
        {
          appid: 10,
          name: 'Fixture',
          playtimeForeverMinutes: 45,
          price: { finalMinor: 1200 },
        },
      ],
    }),
    getInventory: async () => ({
      partial,
      items: [{ appid: 730, marketHashName: 'Fixture item', amount: 1, assetid: 'private' }],
    }),
  }
  const window: Record<string, unknown> = {
    friends: async () => ({
      ready: true,
      friends: [{ account_id: 17, persona_name: 'Fixture friend', last_seen_online: 123 }],
    }),
  }
  const signal = new AbortController().signal
  const cleanup = runInNewContext(
    '(' + installSteamSiteApi.toString() + ')("read", "friends", "topup", {sb: {steam}, signal})',
    { window, steam, signal },
  )
  const read = window.read as (method: string, arg?: string) => Promise<unknown>
  expect(await read('getSteamId')).toEqual({ steamId: user.steamId })
  expect(await read('getStoreCountry', '76561198000000002')).toEqual({ country: null })
  expect(await read('getStoreCountry', user.steamId)).toEqual({ country: 'RU' })
  const { account, library, inventory } = (await read('getRateAccountData')) as {
    account: object
    library: { games: object[] }
    inventory: { items: object[] }
  }
  expect(account).not.toHaveProperty('email')
  expect(library.games[0]).toMatchObject({ appid: 10, price: 1200, playtime_forever_minutes: 45 })
  expect(inventory.items).toEqual([{ appid: 730, market_hash_name: 'Fixture item', amount: 1 }])
  expect(await read('getFriends')).toMatchObject({
    ready: true,
    friends: [{ account_id: 17, persona_name: 'Fixture friend' }],
  })
  expect(() => read('getMachineId')).toThrow('Команда недоступна')
  partial = true
  await expect(read('getRateAccountData')).rejects.toThrow('Steam ещё не предоставил все данные')
  locked = true
  await expect(read('getRateAccountData')).rejects.toThrow('семейным режимом')
  cleanup()
  expect(window.read).toBeUndefined()
})
