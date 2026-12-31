import { Configs, configName } from './configs'
export { configName } from './configs'
import { join } from 'node:path'
import { home, type Build, type Plugin } from './update'
import { Page, targets, type Kind } from './cdp'
import { acceptTrade, accountPattern, expectedItem, findTrade, validOfferID } from './trades'
import { renameTab, installTitleController } from './windows'
import { patchCheckoutPopup } from './popup-compat'
import {
  installSteamSiteApi,
  installWebsiteApi,
  siteOrigin,
  sitePlugin,
  siteTimeouts,
  type SiteCall,
  type Delegates,
  delegateNames,
  validSiteCall,
} from './site'
import { confirmationMs, confirmAction, draftForFriend, promptText } from './site-actions'
import { loaderVersion, request } from './net'
import { fullPermissions, effectiveSite, type Permissions } from './permissions'
export { netUrl } from './net'

const stringify = JSON.stringify
const secret = () => crypto.randomUUID().replaceAll('-', '')
const fw = 'booster-framework'
const checkout = 'booster-checkout'
const tradeSetting = 'trade_auto_accept'
const defaultConfigDir = join(home, 'configs')
const denied = () => {
  throw Error('Операция недоступна')
}
export class Host {
  readonly sessions = new Map<string, Session>()
  readonly relaySecret = secret()
  readonly configs: Configs
  readonly site: Permissions['site']
  readonly transientConfigs = new Map<string, unknown>()
  readonly countries = new Map<string, string>()
  readonly activeTrades = new Set<string>()
  readonly notificationTimes: number[] = []
  stopping = false
  confirming = false
  confirm = confirmAction
  constructor(
    readonly build: Build,
    readonly configDir = defaultConfigDir,
    readonly setupId: string = crypto.randomUUID(),
    readonly permissions: Permissions = fullPermissions(),
  ) {
    this.build = { ...build, plugins: build.plugins.filter((p) => permissions.plugins[p.id] === true) }
    this.configs = new Configs(configDir)
    this.site = effectiveSite(permissions)
  }
}
export class Session {
  readonly page: Page
  private readonly tokens = new Map<string, string>()
  private readonly resolver = 'sb_' + secret()
  private readonly dispatch = 'sb_' + secret()
  private readonly titleController = 'sb_' + secret()
  private readonly siteApi = 'sb_' + secret()
  private readonly delegates = Object.fromEntries(
    delegateNames.map((key) => [key, 'sb_' + secret()]),
  ) as Delegates
  private lastRequest = 0
  private settingAccount?: string
  private readonly siteToken = secret()
  private readonly siteRequests = new Map<string, Promise<any>>()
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
      userDisabledPlugins: Object.keys(this.host.permissions.plugins).filter(
        (id) => !this.host.permissions.plugins[id],
      ),
      linuxWebsiteEnabled: this.host.site.enabled,
      plugins: this.kind === 'main' ? [...this.plugins, sitePlugin] : this.plugins,
      _sec: {
        frameworkToken: this.tokens.get(fw),
        resolverName: this.resolver,
        busDispatchName: this.dispatch,
        relaySecret: this.host.relaySecret,
        ...(this.kind === 'main' && this.delegates),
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
    if (this.kind === 'shared' && this.host.permissions.native.windowTitles)
      code.push('(' + installTitleController.toString() + ')(' + stringify(this.titleController) + ')')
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
          [this.siteApi, this.delegates, this.host.permissions.data, this.host.site]
            .map((name) => stringify(name))
            .join(',') +
          ')})',
      )
    }
    for (const { id } of this.plugins) {
      code.push(
        'window.__SB_PLUGIN_BOOT__=' + stringify({ id, token: this.tokens.get(id) }),
        scripts[id],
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
    if (!this.host.site.enabled) return denied()
    const main = this.mainSession
    if (
      !main ||
      !(await main.page.evaluate('typeof window[' + stringify(main.siteApi) + ']==="function"'))
    )
      throw Error('Мост сайта ожидает Steam')
    this.page.onBinding = (payload) => void this.receiveWebsite(payload)
    await this.page.bind()
    const args = [
      siteOrigin,
      this.siteToken,
      this.resolver,
      this.host.site.setupId ? this.host.setupId : null,
      siteTimeouts,
    ]
    if (
      !(await this.page.evaluate(
        '(' +
          installWebsiteApi.toString() +
          ')(' +
          args.map((arg) => stringify(arg)).join(',') +
          ',(' +
          validSiteCall.toString() +
          '),' +
          confirmationMs +
          ',' +
          stringify(this.host.site) +
          ',' +
          stringify(this.host.permissions.guards.requireUserGesture) +
          ')',
      ))
    )
      throw Error('Не удалось подключить мост сайта SteamBalance')
  }
  private async receiveWebsite(payload: string) {
    if (this.host.stopping || payload.length > 12000 || this.websiteCalls >= 8) return
    let msg: SiteCall & { token: string; id: number }
    try {
      msg = JSON.parse(payload)
      if (
        !msg ||
        msg.token !== this.siteToken ||
        !Number.isSafeInteger(msg.id) ||
        msg.id <= this.lastRequest ||
        !validSiteCall(msg)
      )
        return
      this.lastRequest = msg.id
    } catch {
      return
    }
    const { token, id, ...call } = msg
    this.websiteCalls++
    let ok = false
    let result: unknown = 'Не удалось получить данные из Steam'
    try {
      const main = this.mainSession
      if (!this.host.site[call.method]) result = 'sb_permission_denied'
      else if (main) {
        const response = await this.dispatchWebsiteCall(main, call)
        if (response?.linuxBridgeError) result = response.linuxBridgeError
        else {
          result = response
          ok = true
        }
      }
    } catch {
      // Keep profile data, product keys and raw exceptions out of the logs.
    } finally {
      this.websiteCalls--
    }
    await this.page
      .evaluate(
        'window[' +
          stringify(this.resolver) +
          ']?.(' +
          id +
          ',' +
          ok +
          ',JSON.parse(' +
          stringify(stringify(result ?? null)) +
          '))',
      )
      .catch(() => {})
  }
  private async dispatchWebsiteCall(main: Session, call: SiteCall) {
    if (
      this.host.permissions.guards.requireUserGesture &&
      !call.method.startsWith('get') &&
      !(await this.page.evaluate('navigator.userActivation?.isActive === true'))
    )
      return { linuxBridgeError: 'sb_user_action_required' }
    if (call.method === 'openFriendChat') {
      const shared = [...this.host.sessions.values()].find((s) => s.kind === 'shared' && !s.page.closed)
      const account = await main.currentAccount()
      if (!shared || !account || this.page.closed || this.host.stopping) return { ok: false }
      const args = [call.steamId, call.text, account].map((v) => stringify(v)).join(',')
      return shared.page.evaluate(
        '(' + draftForFriend.toString() + ')(' + args + ')',
        siteTimeouts.openFriendChat,
      )
    }
    if (!['purchaseKey', 'activateKey', 'setTradeAutoAccept'].includes(call.method))
      return main.callSteamFromSite(call)
    const prompt = promptText(call, this.host.permissions.guards)
    if (this.host.confirming) return { linuxBridgeError: 'sb_busy' }
    this.host.confirming = true
    try {
      const account = await main.currentAccount()
      if (
        !account ||
        this.page.closed ||
        this.host.stopping ||
        (prompt && !(await this.host.confirm(prompt))) ||
        this.page.closed ||
        this.host.stopping ||
        this.mainSession !== main ||
        (await main.currentAccount()) !== account
      )
        return { linuxBridgeError: 'sb_cancelled' }
      if (call.method === 'setTradeAutoAccept') main.settingAccount = account
      return await main.callSteamFromSite(call, account)
    } finally {
      main.settingAccount = undefined
      this.host.confirming = false
    }
  }
  private async callSteamFromSite(call: SiteCall, account?: string) {
    const { method } = call
    // Share concurrent reads only. A second order/activation must never be retried or replayed.
    const key = method.startsWith('get') ? stringify(call) : secret()
    const pending = this.siteRequests.get(key)
    if (pending) return pending
    if (this.siteRequests.size >= 8) throw Error('Мост Steam занят')
    const expression =
      'window[' +
      stringify(this.siteApi) +
      '](' +
      stringify(method) +
      ',JSON.parse(' +
      stringify(stringify(call)) +
      '),' +
      (stringify(account) ?? 'undefined') +
      ')'
    const response = this.page.evaluate(expression, siteTimeouts[method])
    this.siteRequests.set(key, response)
    try {
      return await response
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
    if (msg.kind === 'notify' && op === 'log') {
      // The upstream log envelope can contain account data or payment URLs.
      if (args?.level === 'error') console.warn('Плагин сообщил об ошибке:', pluginId)
      return
    }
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
      const current = (await this.callSteamFromSite({ method: 'getSteamId' })) as { steamId?: unknown }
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
    return (
      this.host.permissions.native.trades &&
      this.host.configs.read(this.tradeSettingFile(account))?.enabled === true
    )
  }
  private async configureTrades(op: string, data: unknown) {
    const account = await this.currentAccount()
    if (op === 'config_read') return { data: { enabled: !!account && this.isTradeEnabled(account) } }
    if (!this.host.permissions.native.trades) return denied()
    const enabled = (data as { enabled?: unknown } | null)?.enabled
    if (
      !account ||
      (this.settingAccount && this.settingAccount !== account) ||
      typeof enabled !== 'boolean'
    )
      return denied()
    this.host.configs.write(checkout, this.tradeSettingFile(account), { enabled })
    return { ok: true }
  }
  private async invokeTrade(op: string, args: any) {
    const account = await this.currentAccount()
    const disabled = { status: 'failed', reason: 'disabled' }
    if (!account || !this.isTradeEnabled(account)) {
      return op === 'trades_find' ? { status: 'none' } : disabled
    }
    if (op === 'trades_notify') {
      if (!this.host.permissions.native.tradeNotifications) return {}
      const messages: Record<string, string> = {
        accepted: 'Обмен принят',
        needs_confirmation: 'Steam просит подтвердить обмен',
        not_accepted: 'Steam не принял обмен автоматически',
      }
      const title = Object.hasOwn(messages, args?.kind) ? messages[args.kind] : undefined
      if (!title || typeof args.item !== 'string' || args.item.length > 300) return denied()
      const times = this.host.notificationTimes
      while (times.length && Date.now() - times[0] > 60000) times.shift()
      if (times.length >= 8) return denied()
      times.push(Date.now())
      Bun.spawn(['/usr/bin/notify-send', '--', 'SteamBalance Linux', title + ': ' + args.item], {
        stdout: 'ignore',
        stderr: 'ignore',
      }).unref()
      return {}
    }
    const item = expectedItem(args?.expected)
    if (!item)
      return op === 'trades_find' ? { status: 'none' } : { status: 'skipped', reason: 'unverified_item' }
    const shared = [...this.host.sessions.values()].find((s) => s.kind === 'shared' && !s.page.closed)
    if (!shared) return { status: 'failed', reason: 'steam_unavailable' }
    const access = {
      account,
      relay: shared.page,
      stillEnabled: async () =>
        !this.host.stopping && (await this.currentAccount()) === account && this.isTradeEnabled(account),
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
    if (op === 'log') return {}
    if (op === 'logUserData' && id === fw) {
      // Upstream's bootstrap diagnostic is local. Never emit account data into journald.
      if (
        this.kind === 'main' &&
        this.host.permissions.native.logUserData &&
        typeof args?.login === 'string'
      ) {
        const file = join(this.host.configDir, fw + '-user.json')
        this.host.configs.write(fw, file, {
          setupId: this.host.setupId,
          login: args.login,
          region: typeof args.country === 'string' ? args.country : null,
          currency: typeof args.currency === 'string' ? args.currency : null,
        })
      }
      return {}
    }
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
      let name: string
      try {
        name = configName(args?.name)
      } catch {
        if (op === 'config_read') return { data: null }
        return denied()
      }
      const file = join(this.host.configDir, id + '-' + name + '.json')
      if (args.name === tradeSetting) {
        if (id !== checkout || this.kind !== 'main' || !has('trades')) return denied()
        return this.configureTrades(op, args.data)
      }
      if (args.name === 'trade_urls' && !this.host.permissions.native.persistTradeUrls) {
        if (op === 'config_write') this.host.transientConfigs.set(file, args.data)
        return { ok: true, data: this.host.transientConfigs.get(file) ?? null }
      }
      if (op === 'config_read')
        return { data: this.host.configs.read(file, id === checkout && name === 'trade_accept_done') }
      this.host.configs.write(id, file, args.data)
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
          !other.plugins.some(
            (p) =>
              p.grantedCapabilities.includes('bus') &&
              (topic.startsWith(p.id + '.') ||
                p.subscribeTopics?.some((entry) =>
                  entry.endsWith('.*')
                    ? topic === entry.slice(0, -2) || topic.startsWith(entry.slice(0, -1))
                    : topic === entry,
                )),
          )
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
    if (this.kind === 'shared' && !this.host.permissions.native.windowTitles) {
      if (op === 'listPageTargetIds') return { targetIds: [] }
      if (op === 'injectTabTitleOverride' || op === 'setNativeWindowTitle') return { ok: false }
    }
    if (this.kind === 'shared' && op === 'listPageTargetIds')
      return { targetIds: (await targets()).filter((t) => t.type === 'page').map((t) => t.id) }
    if (this.kind === 'shared' && op === 'injectTabTitleOverride') return renameTab(args)
    if (this.kind === 'shared' && op === 'setNativeWindowTitle' && args?.geometry)
      return this.page.evaluate(
        'window[' +
          stringify(this.titleController) +
          ']?.(JSON.parse(' +
          stringify(stringify(args)) +
          '))',
      )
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
          [this.siteApi, this.resolver, this.dispatch, ...Object.values(this.delegates)]
            .map((name) => 'delete window[' + stringify(name) + ']')
            .join(';') +
          ';void 0',
      )
    } finally {
      this.page.close()
    }
  }
}
