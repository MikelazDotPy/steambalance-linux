// Only run via ./steambalance audit (inside bubblewrap). The framework is
// the candidate IIFE. Steam, checkout, page globals and CDP are local fixtures.
import { Host, Session } from '../src/bridge'
import { Page } from '../src/cdp'
import { createContext, runInContext } from 'node:vm'
import assert from 'node:assert/strict'
const profile = '76561198000000001',
  friend = '76561198000000002'
class Channel extends EventTarget {
  postMessage({ kind, requestId, __sbsec }) {
    let reply =
      kind === 'request-snapshot'
        ? { kind: 'user-snapshot', snapshot: { steamId: profile, accountName: 'test' } }
        : {
            kind: kind.replace(/^get-/, '') + '-ok',
            requestId,
            ...{
              'get-owned-games': {
                result: {
                  ready: true,
                  currency: 'USD',
                  games: [{ appid: 123, name: 'game', price: { finalMinor: 100, originalMinor: 150 } }],
                },
              },
              'get-inventory': { result: { partial: false, perApp: [], items: [] } },
              'get-parental-state': { state: { locked: false } },
              'get-user-account-settings': { email: 'redact@example.test' },
              'get-friends': { result: { ready: true, friends: [{ steamId: friend, accountId: 7 }] } },
              'get-friend-data': {
                outcome: {
                  ok: true,
                  capturedAt: 42,
                  data: { steamId: friend, accountId: 7, library: { visible: true, games: [] } },
                },
              },
              'activate-product-key': { outcome: { ok: true, products: [], transactionId: 'dummy' } },
            }[kind],
          }
    queueMicrotask(() =>
      this.dispatchEvent(new MessageEvent('message', { data: { ...reply, __sbsec } })),
    )
  }
  close() {}
}
const checkout = {
  id: 'booster-checkout',
  apiVersion: 1,
  version: '1.0.0',
  contextKinds: ['main'],
  grantedCapabilities: ['bus'],
  urlPatterns: [],
}
const host = new Host(
  {
    id: 'test',
    version: process.argv[2],
    plugins: [checkout],
    scripts: {
      'booster-framework': await Bun.file('/fixture/framework.js').text(),
      'booster-checkout': `sb.plugins.register({...checkout,displayName:'test',capabilities:['bus'],init({sb:{bus}}){
   for(const [req,res] of [['keys.external-purchase','keys.external-purchase-result'],['topup.external-open','topup.external-open-result'],['trade-auto-accept.request','trade-auto-accept.result']]){
     bus.subscribe('booster-checkout.'+req,d=>bus.publish('booster-checkout.'+res,{reqId:d.reqId,ok:true,enabled:d.enabled??false,orderUid:'test'}))
   }
 }})`,
    },
  },
  '/tmp/configs',
)
host.confirm = async () => {
  throw Error('Unexpected permission prompt')
}
host.countries.set(profile, 'US')
const main = createContext({
  crypto,
  checkout,
  EventTarget,
  Event,
  TextEncoder,
  AbortController,
  AbortSignal,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  URL,
  console,
  BroadcastChannel: Channel,
  location: { origin: 'https://steamloopback.host', href: 'about:blank?createflags=18' },
  document: { readyState: 'complete' },
  history: { pushState() {}, replaceState() {} },
  addEventListener() {},
  removeEventListener() {},
  SteamClient: {},
})
const site = createContext({
  location: { origin: 'https://steambalance.cc' },
  Event,
  setTimeout,
  clearTimeout,
  navigator: { userActivation: { isActive: false } },
  dispatchEvent() {},
})
for (const [kind, ctx] of [
  ['main', main],
  ['site', site],
]) {
  const page = new Page({ type: 'page', title: 'Steam', url: ctx.location.origin, id: kind })
  Object.defineProperty(page, 'closed', { value: false })
  ctx.top = ctx.window = ctx
  ctx.__sb_native = (s) => page.onBinding(s)
  page.bind = async () => {}
  page.evaluate = async (expr) => runInContext(expr, ctx)
  const session = new Session(host, page, kind)
  host.sessions.set(kind, session)
  await session.install()
  if (kind === 'main') {
    for (let i = 0; i < 50 && ctx.__sb_internal?._pluginOutcomes?.length !== 2; i++) await Bun.sleep(10)
    assert.equal(ctx.__sb_internal._pluginOutcomes.filter((p) => p.ok).length, 2)
  }
}
const api = site.SteamBooster
assert.equal((await api.getSteamId()).steamId, profile)
assert.equal((await api.getStoreCountry()).country, 'US')
assert.equal((await api.getFriends()).friends[0].steam_id, friend)
assert.equal((await api.getFriendData(friend)).steam_id, friend)
const rate = await api.getRateAccountData()
assert.equal(rate.account.email, 'redact@example.test')
assert.equal(rate.library.games[0].price, 100)
assert.equal((await api.getTradeAutoAccept()).enabled, false)
assert.equal((await api.setTradeAutoAccept(true)).enabled, true)
assert.equal((await api.openTopup(123)).ok, true)
assert.equal((await api.purchaseKey(45, 'test')).orderUid, 'test')
assert.equal((await api.activateKey('DUMMY')).transactionId, 'dummy')
for (const s of host.sessions.values()) await s.stop()
console.log('fixture-ok')
process.exit(0)
