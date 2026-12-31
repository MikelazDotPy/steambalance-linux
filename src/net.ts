import type { Build, Plugin } from './update'
import type { Permissions } from './permissions'
import { version } from '../package.json'

export const loaderVersion = version + '-linux'
const denied = (): never => {
  throw Error('Недопустимый сетевой запрос')
}
const safeHeaders = new Set([
  'accept',
  'accept-language',
  'content-type',
  'if-match',
  'if-none-match',
  'if-modified-since',
  'if-unmodified-since',
  'cache-control',
  'pragma',
  'range',
  'idempotency-key',
  'x-request-id',
])
type NetArgs = {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  timeoutMs?: number
}

export function netUrl(url: string, plugin: Plugin, apiOnly = false) {
  const u = new URL(url)
  if (
    u.origin !== 'https://steambalance.cc' ||
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    !plugin.allowedHosts?.includes(u.hostname) ||
    (apiOnly && !u.pathname.startsWith('/api/'))
  )
    return denied()
  return u
}
export function netOptions(args: NetArgs, { build, setupId }: { build: Build; setupId: string }) {
  const method = args.method ?? 'GET'
  if (
    !['GET', 'POST'].includes(method) ||
    (args.body !== undefined && (method !== 'POST' || typeof args.body !== 'string')) ||
    (args.headers !== undefined &&
      (!args.headers || typeof args.headers !== 'object' || Array.isArray(args.headers))) ||
    (args.timeoutMs !== undefined && !Number.isFinite(args.timeoutMs))
  )
    return denied()
  const headers = new Headers({
    'user-agent': 'SteamBalance-Linux/' + version,
    'x-booster': 'true',
    'x-booster-injector': loaderVersion,
    'x-booster-framework': build.version,
    'x-booster-plugins': build.plugins
      .map((p) => p.id + '@' + p.version)
      .sort()
      .join(';'),
    accept: 'application/json',
    'x-booster-uuid': setupId,
  })
  if (method === 'POST') headers.set('content-type', 'application/json')
  for (const [key, value] of Object.entries(args.headers ?? {})) {
    if (!safeHeaders.has(key.toLowerCase())) continue
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) return denied()
    headers.set(key, value)
  }
  const timeoutMs = Math.min(9000, Math.max(1, Math.trunc(args.timeoutMs ?? 8500)))
  return { method, headers, timeoutMs }
}

export async function request(
  args: NetArgs,
  plugin: Plugin,
  host: { build: Build; setupId: string; permissions: Permissions },
  send: typeof fetch = fetch,
) {
  const url = netUrl(args.url, plugin, host.permissions.guards.apiOnly)
  const { method, headers, timeoutMs } = netOptions(args, host)
  if (!(method === 'GET' ? host.permissions.native.netGet : host.permissions.native.netPost))
    return denied()
  const response = await send(url, {
    headers,
    method,
    body: args.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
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
    headers: Object.fromEntries(
      [...response.headers].filter(
        ([key]) => !['set-cookie', 'set-cookie2', 'proxy-authenticate'].includes(key.toLowerCase()),
      ),
    ),
    body: Buffer.concat(chunks).toString(),
  }
}
