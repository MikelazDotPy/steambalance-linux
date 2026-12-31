import { delegateNames } from './site'

// Only literal operation names can be identified statically. This is a
// compatibility check, never the authorization decision for a request.
export const nativeOps = new Set([
  'log',
  'logUserData',
  'get_setup_id',
  'net_fetch',
  'config_read',
  'config_write',
  'trades_accept',
  'trades_find',
  'trades_notify',
  'get_store_country',
  'set_store_country',
  'bus.publish',
  'listPageTargetIds',
  'injectTabTitleOverride',
  'setNativeWindowTitle',
])

export function checkFramework(source: string) {
  const calls = new Set(
    Array.from(source.matchAll(/\.(?:call|notify)\s*\(\s*['"`]([\w.-]+)['"`]/g), (m) => m[1]),
  )
  const unknown = Array.from(calls).filter((op) => !nativeOps.has(op))
  if (unknown.length)
    throw Error('Новые операции SteamBooster требуют поддержки в загрузчике — ' + unknown.join(', '))
  const missing = delegateNames.filter((name) => !source.includes(name))
  if (missing.length) throw Error('Изменился API сайта SteamBooster — ' + missing.join(', '))
  return { calls: [...calls].sort(), delegates: delegateNames }
}
