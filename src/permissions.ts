import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { siteTimeouts, type SiteMethod } from './site'
import policy from './policy.json'

export const permissionsPath = join(import.meta.dir, '..', 'permissions.toml')
const enabled = <K extends string>(keys: K[]) =>
  Object.fromEntries(keys.map((key) => [key, true])) as Record<K, boolean>

// The isolated framework check uses this profile, never personal settings.
export function fullPermissions() {
  return {
    site: { enabled: true, setupId: true, ...enabled(Object.keys(siteTimeouts) as SiteMethod[]) },
    data: {
      email: true,
      wallet: true,
      accountDetails: true,
      inventoryDetails: true,
      friendDetails: true,
      partialResults: true,
    },
    guards: {
      requireUserGesture: false,
      confirmPurchase: false,
      confirmActivation: false,
      confirmTradeSetting: false,
      apiOnly: false,
    },
    native: {
      persistentSetupId: true,
      logUserData: true,
      persistTradeUrls: true,
      netGet: true,
      netPost: true,
      trades: true,
      tradeNotifications: true,
      windowTitles: true,
    },
    plugins: enabled(Object.keys(policy)),
  }
}
export type Permissions = ReturnType<typeof fullPermissions>

export function parsePermissions(text: string): Permissions {
  let parsed: unknown
  try {
    parsed = Bun.TOML.parse(text)
  } catch {
    throw Error('Ошибка синтаксиса permissions.toml')
  }
  function check(value: unknown, expected: unknown, path: string) {
    if (typeof expected === 'boolean') {
      if (typeof value !== 'boolean') throw Error(path + ' — ожидалось true или false')
      return
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Нет раздела ' + path)
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(expected as object, key))
        throw Error('Неизвестный параметр ' + path + '.' + key)
    }
    for (const [key, example] of Object.entries(expected as object)) {
      check((value as Record<string, unknown>)[key], example, path + '.' + key)
    }
  }
  check(parsed, fullPermissions(), 'permissions.toml')
  return parsed as Permissions
}
export function readPermissions(file = permissionsPath) {
  return parsePermissions(readFileSync(file, 'utf8'))
}

export function effectiveSite({ site, plugins, native }: Permissions) {
  const result = { ...site }
  if (!plugins['booster-checkout']) {
    result.openTopup = result.purchaseKey = false
  }
  if (!plugins['booster-checkout'] || !native.trades) {
    result.getTradeAutoAccept = result.setTradeAutoAccept = false
  }
  if (!native.netPost) result.purchaseKey = false
  if (!result.enabled)
    for (const key of Object.keys(result) as (keyof typeof result)[]) result[key] = false
  return result
}

// Keep the existing identity CLI as a shortcut to the same setting.
export function setIdentityMode(persistent: boolean, file = permissionsPath) {
  const text = readFileSync(file, 'utf8')
  parsePermissions(text)
  const next = text.replace(/^(\s*persistentSetupId\s*=\s*)(true|false)/m, '$1' + persistent)
  if (parsePermissions(next).native.persistentSetupId !== persistent)
    throw Error('Измените native.persistentSetupId в permissions.toml')
  if (text === next) return
  const temp = file + '.' + crypto.randomUUID()
  writeFileSync(temp, next, { flag: 'wx', mode: 0o600 })
  renameSync(temp, file)
}
