import { fullPermissions } from '../src/permissions'
import { Host, Session } from '../src/bridge'
import { Page } from '../src/cdp'
import { draftForFriend } from '../src/site-actions'

import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { installWebsiteApi, siteOrigin, siteTimeouts, validSiteCall, delegateNames } from '../src/site'

test('Страница получает только предусмотренные команды с привязкой к окну SteamBalance', async () => {
  const requests: { id: number; method: string; token: string; amount?: number }[] = []
  const window = {
    top: null as unknown,
    dispatchEvent: () => true,
    __sb_native: (data: string) => requests.push(JSON.parse(data)),
  }
  const resolveName = 'resolveSteam'
  const args = [
    siteOrigin,
    'fixture-token',
    resolveName,
    'fixture-session',
    siteTimeouts,
    validSiteCall,
    35000,
    fullPermissions().site,
    true,
  ]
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
  const old = page.SteamBooster
  const unanswered = old.getSteamId()
  expect(runInNewContext(code, context)).toBe(true)
  await expect(unanswered).rejects.toThrow('отключён')
  expect(page.SteamBooster).not.toBe(old)
  page.resolveSteam(null)
  expect(page.SteamBooster).toBeUndefined()
})

const account = '76561198000000001'
const friend = '76561198000000002'

// Run the actual serialized page and local plugin in different JS realms.
// Both directions go through the CDP binding and the real session routers.
async function fixture(permissions = fullPermissions()) {
  let steamId = account
  let partial = false
  const calls: unknown[][] = []
  const host = new Host(
    {
      id: 'fixture',
      version: '1.0.0',
      plugins: [],
      hashes: {},
      scripts: {
        'booster-framework': `
    window.__sb_internal={rollbackAll(){}}
    const sec=window.__SB_PLUGINS_MANIFEST__._sec
    for(const name of names) window[sec[name]]=(...args)=>invoke(name,...args)
    delete window.__SB_PLUGINS_MANIFEST__._sec
    `,
      },
    },
    undefined,
    undefined,
    permissions,
  )
  let prompts = 0
  host.confirm = async () => {
    prompts++
    return true
  }
  const signal = new AbortController().signal
  const steam = { getCurrentUser: () => ({ steamId }), getStoreCountry: async () => 'RU' }
  const main: Record<string, any> = {
    sb: { plugins: { register: (plugin: any) => plugin.init({ signal, sb: { steam } }) } },
    names: delegateNames,
    invoke: (name: string, ...args: any[]) => {
      calls.push([name, ...args])
      if (name === 'rateAccountData')
        return {
          account: {
            steam_id: steamId,
            username: 'test',
            email: 'private',
            email_validated: true,
            wallet_balance: 1,
            wallet_balance_formatted: '1',
            is_limited: false,
            avatar: 'data:image/png;base64,test',
            family_view_locked: false,
          },
          library: {
            ready: true,
            games: [{ appid: 12, original_price: 1000, playtime_forever_minutes: 10 }],
          },
          inventory: {
            partial,
            items: [{ appid: 12, amount: 1, market_hash_name: 'Item', assetid: 'private' }],
          },
        }
      if (name === 'friendsData') {
        if (args[0].op === 'friend') return { steam_id: friend, library: { visible: true, games: [] } }
        return {
          ready: true,
          friends: [{ steam_id: friend, account_id: 17, persona_name: 'Name', last_seen_online: 12 }],
        }
      }
      if (name === 'tradeAutoAccept') return { enabled: args[0].enabled ?? false }
      return { ok: true }
    },
  }
  const web: Record<string, any> = {
    dispatchEvent: () => true,
    navigator: { userActivation: { isActive: true } },
    location: { origin: siteOrigin },
    Event,
    setTimeout,
    clearTimeout,
  }
  const sent: string[] = []
  for (const [kind, ctx] of [
    ['main', main],
    ['site', web],
  ] as const) {
    const page = new Page({
      type: 'page',
      title: 'Steam',
      url: kind === 'main' ? 'about:blank?createflags=18' : siteOrigin,
      id: kind,
    })
    Object.defineProperty(page, 'closed', { value: false })
    ctx.window = ctx.top = ctx
    ctx.__sb_native = (payload: string) => {
      sent.push(payload)
      page.onBinding!(payload)
    }
    page.evaluate = async (expr) =>
      expr.startsWith('location.origin') ? true : runInNewContext(expr, ctx)
    page.bind = async () => {}
    const session = new Session(host, page, kind)
    host.sessions.set(kind, session)
    await session.install()
  }
  return {
    api: web.SteamBooster,
    host,
    main,
    web,
    calls,
    sent,
    prompts: () => prompts,
    change: () => {
      steamId = friend
    },
    incomplete: () => {
      partial = true
    },
  }
}

test('Сборщик фреймворка и данные друзей, без почты, баланса и assetid', async () => {
  const permissions = fullPermissions()
  for (const key of Object.keys(permissions.data) as (keyof typeof permissions.data)[])
    permissions.data[key] = false
  const { api, incomplete, calls } = await fixture(permissions)
  expect(await api.getSteamId()).toEqual({ steamId: account })
  expect(await api.getStoreCountry(friend)).toEqual({ country: null })
  expect(await api.getStoreCountry(account)).toEqual({ country: 'RU' })
  const result = await api.getRateAccountData()
  expect(result.account).toEqual({ steam_id: account, username: 'test' })
  expect(result.library.games[0].original_price).toBe(1000)
  expect(result.inventory.items).toEqual([{ appid: 12, amount: 1, market_hash_name: 'Item' }])
  expect((await api.getFriends()).friends).toEqual([
    { steam_id: friend, account_id: 17, persona_name: 'Name' },
  ])
  expect(await api.getFriendData(friend)).toEqual({
    steam_id: friend,
    library: { visible: true, games: [] },
  })
  expect(calls.at(-1)).toEqual(['friendsData', { op: 'friend', steamId: friend }])
  await expect(api.getFriendData('oops')).rejects.toThrow('sb_invalid_request')
  await expect(api.getFriendData(account)).rejects.toThrow('sb_invalid_steam_id')
  incomplete()
  await expect(api.getRateAccountData()).rejects.toThrow('sb_collection_timeout')
})
test('Сайт передаёт параметры штатным обработчикам. Повтор сообщения игнорируется', async () => {
  const { api, host, web, sent, calls, prompts, main } = await fixture()
  expect(Object.keys(api).sort()).toEqual(
    ['isSteamBooster', 'setupId', ...Object.keys(siteTimeouts)].sort(),
  )
  web.navigator.userActivation.isActive = false
  expect(await api.openTopup(12.55)).toEqual({ ok: true })
  expect(await api.openTopup(null)).toEqual({ ok: true })
  expect(await api.getTradeAutoAccept()).toEqual({ enabled: false })
  expect(await api.setTradeAutoAccept(true)).toEqual({ enabled: true })
  expect(await api.purchaseKey(145, 'game')).toEqual({ ok: true })
  expect(await api.activateKey('TEST-KEY')).toEqual({ ok: true })
  web.__sb_native(sent.at(-1))
  await Bun.sleep(0)
  expect(prompts()).toBe(0)
  expect(calls).toEqual([
    ['topupOpen', 12.55],
    ['topupOpen', undefined],
    ['tradeAutoAccept', { op: 'get' }],
    ['tradeAutoAccept', { op: 'set', enabled: true }],
    ['keysPurchase', 145, 'game'],
    ['keysActivate', 'TEST-KEY'],
  ])
  const functions = Object.keys(main).filter((k) => k.startsWith('sb_'))
  await host.sessions.get('site')!.stop()
  await host.sessions.get('main')!.stop()
  expect(web.SteamBooster).toBeUndefined()
  expect(functions.length).toBe(6)
  expect(functions.every((k) => !(k in main))).toBe(true)
})
test('Нет вызова без клика, после отказа, при смене аккаунта и при подмене аргументов', async () => {
  const permissions = fullPermissions()
  Object.assign(permissions.guards, {
    requireUserGesture: true,
    confirmTradeSetting: true,
    confirmActivation: true,
  })
  const { api, web, host, calls, change, sent } = await fixture(permissions)
  web.navigator.userActivation.isActive = false
  expect((await api.purchaseKey(1)).ok).toBe(false)
  await expect(api.activateKey('TEST')).rejects.toThrow()
  await expect(api.setTradeAutoAccept(true)).rejects.toThrow()
  expect(sent).toHaveLength(0)
  web.navigator.userActivation.isActive = true
  await expect(api.setTradeAutoAccept('true')).rejects.toThrow()
  await expect(api.activateKey('bad\n')).rejects.toThrow()
  expect((await api.purchaseKey(-3)).ok).toBe(false)
  host.confirm = async () => false
  await expect(api.activateKey('TEST')).rejects.toThrow('sb_cancelled')
  host.confirm = async () => {
    change()
    return true
  }
  await expect(api.setTradeAutoAccept(true)).rejects.toThrow('sb_cancelled')
  const msg = JSON.parse(sent.at(-1)!)
  for (const method of ['constructor', '__proto__', 'getMachineId', 'setTradeAutoAccept'])
    web.__sb_native(JSON.stringify({ ...msg, id: 100, method, enabled: 'yes' }))
  await Bun.sleep(0)
  expect(calls).toHaveLength(0)
})
test('Чат открывается только для друга. Черновик не затирается и не отправляется', async () => {
  const view = {
    text_entry: '',
    GetVisibilityState: () => 3,
    AddPendingText: (v: string) => {
      view.text_entry = v
    },
    chat: {},
  }
  const chat = { m_rgChatViews: [view] }
  view.chat = chat
  const posts: string[] = []
  const window = {
    g_FriendsUIApp: {
      ChatStore: { GetFriendChat: () => chat },
      FriendStore: {
        friends_list_ready: true,
        self: { steamid64: account },
        all_friends: [{ is_friend: true, steamid64: friend, accountid: 42 }],
      },
    },
    SteamClient: { Messaging: { PostMessage: (_app: string, op: string) => posts.push(op) } },
  }
  const run = (id: string, text: string) =>
    runInNewContext('(' + draftForFriend.toString() + ')(id,text,account)', {
      window,
      id,
      text,
      account,
    })
  expect(await run(account, 'wrong')).toEqual({ ok: false })
  expect(await run(friend, 'draft')).toEqual({ ok: true })
  expect(await run(friend, 'replace')).toEqual({ ok: false })
  expect(view.text_entry).toBe('draft')
  expect(posts).toEqual(['OpenFriendChat', 'OpenFriendChat'])
})

test('Оценка учитывает семейный режим и не передаёт сайту внутренние ошибки', async () => {
  const { main, api } = await fixture()
  main.invoke = () => {
    throw Error('sb_family_view_locked: private')
  }
  await expect(api.getRateAccountData()).rejects.toThrow(/^sb_family_view_locked$/)
  main.invoke = () => {
    throw Error('arbitrary internal information')
  }
  await expect(api.getFriends()).rejects.toThrow(/^sb_steam_error$/)
})
test('До подтверждения заказа второй запрос не открывает диалог и не выполняется', async () => {
  const permissions = fullPermissions()
  permissions.guards.confirmPurchase = true
  const { host, api, calls } = await fixture(permissions)
  const confirmation = Promise.withResolvers<boolean>()
  host.confirm = () => confirmation.promise
  const order = api.purchaseKey(111)
  await expect(api.activateKey('DUMMY')).rejects.toThrow('sb_busy')
  expect(calls).toEqual([])
  confirmation.resolve(true)
  expect(await order).toEqual({ ok: true })
  expect(calls).toEqual([['keysPurchase', 111, undefined]])
})

test('Полный режим передаёт поля сборщиков, включая неполную инвентаризацию', async () => {
  const { api, incomplete } = await fixture()
  incomplete()
  const rate = await api.getRateAccountData()
  expect(rate.account).toMatchObject({
    email: 'private',
    email_validated: true,
    wallet_balance: 1,
    wallet_balance_formatted: '1',
    is_limited: false,
    avatar: 'data:image/png;base64,test',
  })
  expect(rate.inventory.partial).toBe(true)
  expect(rate.inventory.items[0].assetid).toBe('private')
  expect((await api.getFriends()).friends[0].last_seen_online).toBe(12)
})
test('Отключённые команды недоступны на странице и через прямой вызов моста', async () => {
  const permissions = fullPermissions()
  Object.assign(permissions.site, { getSteamId: false, setupId: false, activateKey: false })
  permissions.data.wallet = false
  const { api, web, sent, calls } = await fixture(permissions)
  for (const key of ['getSteamId', 'setupId', 'activateKey']) expect(api).not.toHaveProperty(key)
  const { account } = await api.getRateAccountData()
  expect(account).not.toHaveProperty('steam_id')
  expect(account).not.toHaveProperty('wallet_balance')
  expect(account.email).toBe('private')
  web.__sb_native(
    JSON.stringify({ ...JSON.parse(sent[0]), id: 2, method: 'activateKey', productKey: 'TEST' }),
  )
  await Bun.sleep(0)
  expect(calls).toEqual([['rateAccountData']])
})

test('При включённой проверке клика загрузчик повторно проверяет действие на странице', async () => {
  const permissions = fullPermissions()
  permissions.guards.requireUserGesture = true
  const { web, api, sent, calls } = await fixture(permissions)
  await api.getSteamId()
  web.navigator.userActivation.isActive = false
  web.__sb_native(JSON.stringify({ ...JSON.parse(sent[0]), id: 2, method: 'openTopup' }))
  await Bun.sleep(0)
  expect(calls).toEqual([])
})
