import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { expectedItem, inspectOffer } from '../src/trades'

const account = '76561198000000001'
const offer = '1234'
const item = { appid: 730, assetid: '348922340999', market_hash_name: 'Fixture item' }

function fixture() {
  const buyer = { bReady: false }
  let submissions = 0
  const asset = { appid: item.appid, assetid: item.assetid, contextid: '2', amount: 1 }
  const window = {
    g_steamID: account,
    g_bTradeOffer: true,
    g_ulTradePartnerSteamID: '76561198000000002',
    g_rgCurrentTradeStatus: {
      me: { assets: [] as (typeof asset)[], currency: [] as number[] },
      them: { assets: [asset], currency: [] as number[] },
    },
    GTradeStateManager: {
      m_nTradeOfferID: offer,
      m_eTradeOfferState: 1,
      TRADE_OFFER_STATE_VIEW: 1,
      m_bCaptchaReady: true,
      m_Recaptcha: null as number | null,
      ConfirmTradeOffer() {
        submissions++
        return {
          done(callback: (data: object) => void) {
            callback({ needs_mobile_confirmation: true })
            return { fail() {} }
          },
        }
      },
    },
    UserYou: buyer,
    UserThem: { findAsset: () => ({ market_hash_name: item.market_hash_name }) },
    ToggleReady: (ready: boolean) => {
      buyer.bReady = ready
    },
  }
  const context = {
    window,
    location: { origin: 'https://steamcommunity.com', pathname: '/tradeoffer/' + offer + '/' },
    document: {
      getElementById: () => ({ getClientRects: () => [1], classList: { contains: () => buyer.bReady } }),
    },
    args: [account, offer, item, false],
  }
  return {
    window,
    context,
    submissions: () => submissions,
    run: (accept: boolean) => {
      context.args[3] = accept
      return runInNewContext('(' + inspectOffer.toString() + ')(...args)', context)
    },
  }
}

test('Поиск проверяет предмет, но не подтверждает предложение', async () => {
  const f = fixture()
  expect(await f.run(false)).toEqual({ status: 'matched' })
  expect(f.submissions()).toBe(0)
  expect(expectedItem({ ...item, assetid: '' })).toBeUndefined()
})

test('Совпавший входящий предмет принимается через функцию Steam с ответом о подтверждении', async () => {
  const f = fixture()
  expect(await f.run(true)).toEqual({ status: 'accepted', needs_confirmation: true })
  expect(f.submissions()).toBe(1)
})

test('Чужой аккаунт, исходящие предметы, подменённый предмет и CAPTCHA останавливают принятие', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => {
      f.window.g_steamID = '76561198000000003'
    },
    (f: ReturnType<typeof fixture>) => {
      f.window.g_rgCurrentTradeStatus.me.assets.push(f.window.g_rgCurrentTradeStatus.them.assets[0])
    },
    (f: ReturnType<typeof fixture>) => {
      f.window.g_rgCurrentTradeStatus.them.assets[0].assetid = '94949932'
    },
    (f: ReturnType<typeof fixture>) => {
      f.window.GTradeStateManager.m_Recaptcha = 0
    },
    (f: ReturnType<typeof fixture>) => {
      f.window.ToggleReady = () => {}
    },
  ]) {
    const f = fixture()
    change(f)
    expect((await f.run(true)).status).not.toBe('accepted')
    expect(f.submissions()).toBe(0)
  }
})

test('Ответы о причине пропуска обмена совпадают с контрактом Checkout', async () => {
  const f = fixture()
  f.window.g_rgCurrentTradeStatus.me.currency.push(1)
  expect(await f.run(true)).toEqual({ status: 'skipped', reason: 'gives_items' })
  f.window.g_rgCurrentTradeStatus.me.currency = []
  f.window.g_rgCurrentTradeStatus.them.assets[0].amount = 2
  expect(await f.run(true)).toEqual({ status: 'skipped', reason: 'item_mismatch' })
  f.window.GTradeStateManager.m_eTradeOfferState = 2
  expect(await f.run(true)).toEqual({ status: 'skipped', reason: 'not_active' })
  f.window.g_steamID = ''
  expect(await f.run(true)).toEqual({ status: 'failed', reason: 'no_session' })
  expect(f.submissions()).toBe(0)
})
