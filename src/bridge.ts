import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { home, save, type Build, type Plugin } from './update'
import { Page, targets, type Kind } from './cdp'
import { acceptTrade, accountPattern, expectedItem, findTrade, validOfferID } from './trades'
import { renameTab } from './windows'
import { patchCheckoutPopup } from './popup-compat'
import {
  installSteamSiteApi,
  installWebsiteApi,
  siteOrigin,
  sitePlugin,
  siteTimeouts,
  type SiteMethod,
} from './site'
import { version } from '../package.json'

const stringify = JSON.stringify
const secret = () => crypto.randomUUID().replaceAll('-', '')
const fw = 'booster-framework'
const checkout = 'booster-checkout'
const tradeSetting = 'trade_auto_accept'
const loaderVersion = version + '-linux'
const defaultConfigDir = join(home, 'configs')
const denied = () => {
  throw Error('Операция недоступна')
}
export function netUrl(url: string, plugin: Plugin) {
  const u = new URL(url)
  if (
    u.origin !== 'https://steambalance.cc' ||
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    !plugin.allowedHosts?.includes(u.hostname) ||
    !u.pathname.startsWith('/api/')
  )
    return denied()
  return u
}
async function request(args: any, plugin: Plugin, { build, setupId }: Host) {
  const url = netUrl(args.url, plugin)
  if (
    !['GET', 'POST'].includes(args.method) ||
    (args.body !== undefined && typeof args.body !== 'string')
  )
    return denied()
  const headers = new Headers({
    'x-booster': 'true',
    'x-booster-injector': loaderVersion,
    'x-booster-framework': build.version,
    'x-booster-plugins': build.plugins.map((p) => p.id + '@' + p.version).join(';'),
    accept: 'application/json',
    'x-booster-uuid': setupId,
  })
  if (args.method === 'POST') headers.set('content-type', 'application/json')
  const response = await fetch(url, {
    headers,
    method: args.method,
    body: args.body,
    redirect: 'error',
    signal: AbortSignal.timeout(8500),
  })
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    if ((size += chunk.length) > 4 * 1024 * 1024) return denied()
    chunks.push(chunk)
  }
  return {
    status: response.status,
    ok: response.ok,
    headers: { 'content-type': response.headers.get('content-type') },
    body: Buffer.concat(chunks).toString(),
  }
}
export function configName(name: string) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,80}$/.test(name)) return denied()
  return name
}
export class Host {
  readonly sessions = new Map<string, Session>()
  readonly relaySecret = secret()
  // Resolve checkout immediately, without a permanent cross-session install identifier.
  readonly setupId = crypto.randomUUID()
  readonly transientConfigs = new Map<string, unknown>()
  readonly countries = new Map<string, string>()
  readonly activeTrades = new Set<string>()
  stopping = false
  constructor(
    readonly build: Build,
    readonly configDir = defaultConfigDir,
  ) {}
}
export class Session {
  readonly page: Page
  private readonly tokens = new Map<string, string>()
  private readonly resolver = 'sb_' + secret()
  private readonly dispatch = 'sb_' + secret()
  private readonly siteApi = 'sb_' + secret()
  private readonly siteFriends = 'sb_' + secret()
  private readonly siteTopup = 'sb_' + secret()
  private readonly siteToken = secret()
  private readonly siteRequests = new Map<string, Promise<unknown>>()
  private websiteCalls = 0
  readonly plugins: Plugin[]
  constructor(
    readonly host: Host,
    page: Page,
    readonly kind: Kind,
  ) {
    this.page = page
    this.plugins = host.build.plugins.filter(
      (p) =>
        p.contextKinds.includes(kind) &&
        (kind !== 'web' || p.urlPatterns.some((re) => new RegExp(re).test(page.target.url))),
    )
    for (const id of [fw, ...this.plugins.map((p) => p.id)]) this.tokens.set(id, secret())
    if (kind === 'main') this.tokens.set(sitePlugin.id, secret())
  }
  async install() {
    if (this.kind === 'site') return this.installWebsite()
    const page = this.page
    const { scripts } = this.host.build
    const origin = this.kind === 'web' ? new URL(page.target.url).origin : 'https://steamloopback.host'
    const valid = await page.evaluate(
      'location.origin===' +
        stringify(origin) +
        ' && typeof SteamClient==="object" && document.readyState!=="loading"',
    )
    if (!valid) throw Error('Окно Steam ещё не готово')
    page.onBinding = (payload) => {
      void this.receive(payload)
    }
    await page.bind()
    const manifest = {
      injectorVersion: loaderVersion,
      contextKind: this.kind,
      userDisabledPlugins: [],
      plugins: this.kind === 'main' ? [...this.plugins, sitePlugin] : this.plugins,
      _sec: {
        frameworkToken: this.tokens.get(fw),
        resolverName: this.resolver,
        busDispatchName: this.dispatch,
        relaySecret: this.host.relaySecret,
        ...(this.kind === 'main' && { friendsData: this.siteFriends, topupOpen: this.siteTopup }),
      },
    }
    // Register the original bundles in one JS task, before the framework drains its registry.
    let framework = scripts[fw]
    if (this.kind === 'shared' && typeof framework === 'string') {
      const compat = patchCheckoutPopup(framework)
      framework = compat.source
      if (!compat.applied)
        console.warn('Linux popup: структура новой сборки изменилась, используется оригинал')
    }
    const code = ['window.__SB_PLUGINS_MANIFEST__=' + stringify(manifest), framework]
    for (const { id } of this.plugins) {
      code.push(
        'window.__SB_PLUGIN_BOOT__=' + stringify({ id, token: this.tokens.get(id) }),
        scripts[id],
      )
    }
    if (this.kind === 'main') {
      const { id, version, apiVersion, contextKinds, grantedCapabilities } = sitePlugin
      code.push(
        'window.__SB_PLUGIN_BOOT__=' + stringify({ id, token: this.tokens.get(id) }),
        'sb.plugins.register({...' +
          stringify({
            id,
            version,
            apiVersion,
            contextKinds,
            displayName: 'SteamBalance',
            capabilities: grantedCapabilities,
          }) +
          ',init:(' +
          installSteamSiteApi.toString() +
          ').bind(null,' +
          [this.siteApi, this.siteFriends, this.siteTopup].map((name) => stringify(name)).join(',') +
          ')})',
      )
    }
    code.push(
      'delete window.__SB_PLUGIN_BOOT__',
      this.kind === 'shared' ? '!!window.__sb_relay_started' : '!!window.__sb_internal',
    )
    if (!(await page.evaluate(code.join('\n;\n')))) throw Error('Фреймворк не загрузился')
  }
  private get mainSession() {
    return [...this.host.sessions.values()].find((s) => s.kind === 'main' && !s.page.closed)
  }
  private async installWebsite() {
    const main = this.mainSession
    if (
      !main ||
      !(await main.page.evaluate('typeof window[' + stringify(main.siteApi) + ']==="function"'))
    )
      throw Error('Мост сайта ожидает Steam')
    this.page.onBinding = (payload) => void this.receiveWebsite(payload)
    await this.page.bind()
    const args = [siteOrigin, this.siteToken, this.resolver, this.host.setupId, siteTimeouts]
    if (
      !(await this.page.evaluate(
        '(' + installWebsiteApi.toString() + ')(' + args.map((arg) => stringify(arg)).join(',') + ')',
      ))
    )
      throw Error('Не удалось подключить мост сайта SteamBalance')
  }
  private async receiveWebsite(payload: string) {
    if (this.host.stopping || payload.length > 512 || this.websiteCalls >= 8) return
    let msg: { token: string; id: number; method: SiteMethod; expectedId?: string; amount?: number }
    try {
      msg = JSON.parse(payload)
      if (
        !msg ||
        msg.token !== this.siteToken ||
        !Number.isSafeInteger(msg.id) ||
        typeof msg.method !== 'string' ||
        !Object.hasOwn(siteTimeouts, msg.method)
      )
        return
      if (
        msg.expectedId !== undefined &&
        (msg.method !== 'getStoreCountry' ||
          typeof msg.expectedId !== 'string' ||
          !/^\d{17}$/.test(msg.expectedId))
      )
        return
      if (
        msg.amount !== undefined &&
        (msg.method !== 'openTopup' || !Number.isSafeInteger(msg.amount) || msg.amount <= 0)
      )
        return
    } catch {
      return
    }
    this.websiteCalls++
    let ok = false
    let result: unknown = 'Не удалось получить данные из Steam'
    try {
      const main = this.mainSession
      if (main) {
        result = await main.callSteamFromSite(msg.method, msg.expectedId ?? msg.amount)
        ok = true
      }
    } catch {
      // Browser clients get a generic failure; profile data is never written to logs.
    } finally {
      this.websiteCalls--
    }
    await this.page
      .evaluate(
        'window[' +
          stringify(this.resolver) +
          ']?.(' +
          msg.id +
          ',' +
          ok +
          ',JSON.parse(' +
          stringify(stringify(result ?? null)) +
          '))',
      )
      .catch(() => {})
  }
  private async callSteamFromSite(method: SiteMethod, argument?: string | number) {
    const key = method + ':' + (argument ?? '')
    const pending = this.siteRequests.get(key)
    if (pending) return pending
    if (this.siteRequests.size >= 8) throw Error('Мост Steam занят')
    const expression =
      'window[' +
      stringify(this.siteApi) +
      '](' +
      stringify(method) +
      ',' +
      (stringify(argument) ?? 'undefined') +
      ')'
    const call = this.page.evaluate(expression, siteTimeouts[method])
    this.siteRequests.set(key, call)
    try {
      return await call
    } finally {
      this.siteRequests.delete(key)
    }
  }
  private async receive(payload: string) {
    if (this.host.stopping) return
    let msg: any
    try {
      if (Buffer.byteLength(payload) > 65536) return
      msg = JSON.parse(payload)
      if (!msg || !this.tokens.has(msg.pluginId) || this.tokens.get(msg.pluginId) !== msg.token) return
    } catch {
      return
    }
    const { requestId, op, pluginId, args } = msg
    if (!Number.isSafeInteger(requestId) || requestId <= 0) return
    let response: object
    try {
      response = { ok: true, result: await this.invoke(op, pluginId, args) }
    } catch {
      response = { ok: false, error: 'Operation unavailable in Linux loader' }
      if (typeof op === 'string' && /^[a-zA-Z_\.]{1,48}$/.test(op))
        console.warn('Операция не выполнена:', pluginId, op)
    }
    await this.page
      .evaluate(
        'window[' +
          stringify(this.resolver) +
          ']?.(' +
          requestId +
          ',JSON.parse(' +
          stringify(stringify(response)) +
          '))',
      )
      .catch(() => {})
  }
  private async currentAccount(): Promise<string | undefined> {
    try {
      const current = (await this.callSteamFromSite('getSteamId')) as { steamId?: unknown }
      if (typeof current?.steamId === 'string' && accountPattern.test(current.steamId)) {
        return current.steamId
      }
    } catch {
      // The main window has not established its account yet.
    }
  }
  private tradeSettingFile(account: string) {
    return join(this.host.configDir, checkout + '-' + tradeSetting + '-' + account + '.json')
  }
  private isTradeEnabled(account: string) {
    try {
      return JSON.parse(readFileSync(this.tradeSettingFile(account), 'utf8'))?.enabled === true
    } catch {
      return false
    }
  }
  private async configureTrades(op: string, data: unknown) {
    const account = await this.currentAccount()
    if (op === 'config_read') return { data: { enabled: !!account && this.isTradeEnabled(account) } }
    const enabled = (data as { enabled?: unknown } | null)?.enabled
    if (!account || typeof enabled !== 'boolean') return denied()
    save(this.tradeSettingFile(account), { enabled })
    return { ok: true }
  }
  private async invokeTrade(op: string, args: any) {
    const account = await this.currentAccount()
    const disabled = { status: 'failed', reason: 'disabled' }
    if (!account || !this.isTradeEnabled(account)) {
      return op === 'trades_find' ? { status: 'not_found' } : disabled
    }
    if (op === 'trades_notify') {
      const messages: Record<string, string> = {
        accepted: 'Обмен принят',
        needs_confirmation: 'Steam просит подтвердить обмен',
        not_accepted: 'Steam не принял обмен автоматически',
      }
      const title = Object.hasOwn(messages, args?.kind) ? messages[args.kind] : undefined
      if (!title || typeof args.item !== 'string' || args.item.length > 300) return denied()
      Bun.spawn(['/usr/bin/notify-send', '--', 'SteamBalance Linux', title + ': ' + args.item], {
        stdout: 'ignore',
        stderr: 'ignore',
      }).unref()
      return {}
    }
    const item = expectedItem(args?.expected)
    if (!item)
      return op === 'trades_find'
        ? { status: 'not_found' }
        : { status: 'skipped', reason: 'unverified_item' }
    const shared = [...this.host.sessions.values()].find((s) => s.kind === 'shared' && !s.page.closed)
    if (!shared) return { status: 'failed', reason: 'steam_unavailable' }
    const access = {
      account,
      relay: shared.page,
      stillEnabled: async () =>
        this.isTradeEnabled(account) && (await this.currentAccount()) === account,
    }
    if (op === 'trades_find') return findTrade(access, item)
    const offer = args.tradeofferid
    if (!validOfferID(offer)) return { status: 'skipped', reason: 'invalid_offer' }
    if (this.host.activeTrades.has(offer)) return { status: 'failed', reason: 'busy' }
    this.host.activeTrades.add(offer)
    try {
      return await acceptTrade(access, offer, item)
    } finally {
      this.host.activeTrades.delete(offer)
    }
  }
  private async invoke(op: string, id: string, args: any) {
    const plugin = this.plugins.find((p) => p.id === id)
    const has = (c: string) => plugin?.grantedCapabilities.includes(c)
    if (op === 'log' || op === 'logUserData') return {}
    if (op === 'get_setup_id' && id === fw) return { setupId: this.host.setupId }
    if (op === 'net_fetch' && plugin && has('net')) return request(args, plugin, this.host)
    if (
      id === checkout &&
      this.kind === 'main' &&
      has('trades') &&
      ['trades_accept', 'trades_find', 'trades_notify'].includes(op)
    )
      return this.invokeTrade(op, args)
    if ((op === 'config_write' || op === 'config_read') && has('configs')) {
      mkdirSync(this.host.configDir, { mode: 0o700, recursive: true })
      const file = join(this.host.configDir, id + '-' + configName(args.name) + '.json')
      if (args.name === tradeSetting) {
        if (id !== checkout || this.kind !== 'main' || !has('trades')) return denied()
        return this.configureTrades(op, args.data)
      }
      if (args.name === 'trade_urls') {
        if (op === 'config_write') this.host.transientConfigs.set(file, args.data)
        return { ok: true, data: this.host.transientConfigs.get(file) ?? null }
      }
      if (op === 'config_read')
        return { data: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null }
      save(file, args.data)
      return { ok: true }
    }
    if (id !== fw) return denied()
    if (op === 'get_store_country') return { country: this.host.countries.get(args.steamId) ?? null }
    if (
      op === 'set_store_country' &&
      new URL(this.page.target.url).origin === 'https://store.steampowered.com' &&
      /^[0-9]{1,20}$/.test(args.steamId) &&
      /^[a-z]{2}$/i.test(args.country)
    ) {
      this.host.countries.set(args.steamId, args.country)
      return {}
    }
    if (op === 'bus.publish') {
      const { topic, data } = args
      if (
        typeof topic !== 'string' ||
        !/^[a-z][a-z0-9.-]{0,63}$/.test(topic) ||
        !this.plugins.some(
          (p) => p.grantedCapabilities.includes('bus') && topic.startsWith(p.id + '.'),
        ) ||
        Buffer.byteLength(stringify(data)) > 16384
      )
        return denied()
      for (const other of this.host.sessions.values()) {
        if (
          other === this ||
          !other.plugins.some((p) => topic.startsWith(p.id + '.') || p.subscribeTopics?.includes(topic))
        )
          continue
        void other.page
          .evaluate(
            'window[' +
              stringify(other.dispatch) +
              ']?.(' +
              stringify(topic) +
              ',JSON.parse(' +
              stringify(stringify(data)) +
              '))',
          )
          .catch(() => {})
      }
      return {}
    }
    if (this.kind === 'shared' && op === 'listPageTargetIds')
      return { targetIds: (await targets()).filter((t) => t.type === 'page').map((t) => t.id) }
    if (this.kind === 'shared' && op === 'injectTabTitleOverride') return renameTab(args)
    if (this.kind === 'shared' && op === 'setNativeWindowTitle') return { ok: false }
    return denied()
  }
  async stop() {
    try {
      if (this.kind === 'shared') await this.page.closeBackgroundTargets()
      if (this.kind === 'site') {
        await this.page.evaluate('window[' + stringify(this.resolver) + ']?.(null)')
        return
      }
      await this.page.evaluate(
        'window.__sb_internal?.rollbackAll();window.__sb_relay_teardown?.();delete window.__SB_PLUGINS_MANIFEST__;delete window.__SB_BOOSTER_UUID__;' +
          [this.siteApi, this.siteFriends, this.siteTopup]
            .map((name) => 'delete window[' + stringify(name) + ']')
            .join(';') +
          ';void 0',
      )
    } finally {
      this.page.close()
    }
  }
}
