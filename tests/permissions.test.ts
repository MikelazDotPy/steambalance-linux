import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  effectiveSite,
  fullPermissions,
  parsePermissions,
  readPermissions,
  setIdentityMode,
} from '../src/permissions'

const defaults = Object.entries(fullPermissions())
  .map(
    ([section, entries]) =>
      '[' +
      section +
      ']\n' +
      Object.entries(entries)
        .map(([k, v]) => k + ' = ' + v)
        .join('\n'),
  )
  .join('\n')

test('Проверка прав до запуска отвергает неизвестные, отсутствующие и ошибочные параметры', () => {
  expect(parsePermissions(defaults)).toEqual(fullPermissions())
  expect(() => parsePermissions(defaults + '\nextra = false')).toThrow('extra')
  expect(() => parsePermissions(defaults.replace('wallet = true', ''))).toThrow('data.wallet')
  expect(() => parsePermissions(defaults.replace('email = true', 'email = "true"'))).toThrow(
    'data.email',
  )
  expect(() => parsePermissions('[')).toThrow('синтаксиса')
})
test('Права сайта учитывают выключенные плагины и службы', () => {
  const p = fullPermissions()
  p.native.netPost = false
  expect(effectiveSite(p)).toMatchObject({ purchaseKey: false, openTopup: true })
  p.native.trades = false
  expect(effectiveSite(p)).toMatchObject({ getTradeAutoAccept: false, setTradeAutoAccept: false })
  p.plugins['booster-checkout'] = false
  expect(effectiveSite(p).openTopup).toBe(false)
  expect(effectiveSite(p).getRateAccountData).toBe(true)
  p.site.enabled = false
  expect(Object.values(effectiveSite(p)).some(Boolean)).toBe(false)
  expect(p.site.purchaseKey).toBe(true)
})
test('Команда identity меняет только persistentSetupId и сохраняет комментарии', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbl-permissions-'))
  try {
    const file = join(dir, 'permissions.toml')
    const original = defaults + '\n# test\n'
    writeFileSync(file, original)
    setIdentityMode(false, file)
    expect(readPermissions(file).native.persistentSetupId).toBe(false)
    setIdentityMode(true, file)
    expect(readFileSync(file, 'utf8')).toBe(original)
  } finally {
    rmSync(dir, { recursive: true })
  }
})
