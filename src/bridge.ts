import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { home, save, type Build, type Plugin } from './update'
import { Page, type Kind } from './cdp'
import { version } from '../package.json'

const stringify = JSON.stringify
const secret = () => crypto.randomUUID().replaceAll('-', '')
const fw = 'booster-framework'
const loaderVersion = version + '-linux'
const configDir = join(home, 'configs')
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
  constructor(readonly build: Build) {}
}
export class Session {
  readonly page: Page
  private readonly tokens = new Map<string, string>()
  private readonly resolver = 'sb_' + secret()
  private readonly dispatch = 'sb_' + secret()
  readonly plugins: Plugin[]
  constructor(
    readonly host: Host,
    page: Page,
    readonly kind: Kind,
  ) {
    this.page = page
    this.plugins = host.build.plugins
      .filter(
        (p) =>
          p.contextKinds.includes(kind) &&
          (kind !== 'web' || p.urlPatterns.some((re) => new RegExp(re).test(page.target.url))),
      )
      .map((p) => ({ ...p, grantedCapabilities: p.grantedCapabilities.filter((c) => c !== 'trades') }))
    for (const id of [fw, ...this.plugins.map((p) => p.id)]) this.tokens.set(id, secret())
  }
  async install() {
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
      plugins: this.plugins,
      _sec: {
        frameworkToken: this.tokens.get(fw),
        resolverName: this.resolver,
        busDispatchName: this.dispatch,
        relaySecret: this.host.relaySecret,
      },
    }
    // Register the original bundles in one JS task, before the framework drains its registry.
    const code = ['window.__SB_PLUGINS_MANIFEST__=' + stringify(manifest), scripts[fw]]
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
  private async receive(payload: string) {
    let msg: any
    try {
      if (Buffer.byteLength(payload) > 65536) return
      msg = JSON.parse(payload)
      if (!msg || !this.tokens.has(msg.pluginId) || this.tokens.get(msg.pluginId) !== msg.token) return
    } catch {
      return
    }
    const { requestId, op, pluginId, args } = msg
    let response: object
    try {
      response = { ok: true, result: await this.invoke(op, pluginId, args) }
    } catch {
      response = { ok: false, error: 'Operation unavailable in Linux loader' }
      if (typeof op === 'string' && /^[a-zA-Z_\.]{1,48}$/.test(op))
        console.warn('Операция не выполнена:', pluginId, op)
    }
    if (!Number.isSafeInteger(requestId)) return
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
  private async invoke(op: string, id: string, args: any) {
    const plugin = this.plugins.find((p) => p.id === id)
    const has = (c: string) => plugin?.grantedCapabilities.includes(c)
    if (op === 'log' || op === 'logUserData') return {}
    if (op === 'get_setup_id' && id === fw) return { setupId: this.host.setupId }
    if (op === 'net_fetch' && plugin && has('net')) return request(args, plugin, this.host)
    if ((op === 'config_write' || op === 'config_read') && has('configs')) {
      mkdirSync(configDir, { mode: 0o700, recursive: true })
      const file = join(configDir, id + '-' + configName(args.name) + '.json')
      if (args.name === 'trade_auto_accept') {
        if (op === 'config_write' && args.data?.enabled) return denied()
        return { ok: true, data: { enabled: false } }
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
      return { targetIds: [...this.host.sessions.keys()] }
    if (this.kind === 'shared' && ['setNativeWindowTitle', 'injectTabTitleOverride'].includes(op))
      return { ok: false }
    return denied()
  }
  async stop() {
    try {
      await this.page.evaluate(
        'window.__sb_internal?.rollbackAll();window.__sb_relay_teardown?.();delete window.__SB_PLUGINS_MANIFEST__;delete window.__SB_BOOSTER_UUID__;void 0',
      )
    } finally {
      this.page.close()
    }
  }
}
