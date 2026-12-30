import { test, expect } from 'bun:test'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, rmSync, copyFileSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { kind, type Target, Page } from '../src/cdp'
import { Host, Session, configName, netUrl } from '../src/bridge'
import { revert, switchTo, validate, root, type Build } from '../src/update'
import policy from '../src/policy.json'

const plugins = Object.entries(policy).map(([id, meta]) => ({ id, version: '1.2.3', ...meta }))
const checkout = plugins.find((p) => p.id === 'booster-checkout')!
const target = (url: string, title = 'Steam'): Target => ({ url, title, type: 'page', id: '0123456789' })
const main = target('about:blank?createflags=18')
const shared = target('https://steamloopback.host/index.html', 'SharedJSContext')
const store = target('https://store.steampowered.com/')
const dummy: Build = { id: 'fixture', version: '1.2.3', plugins, hashes: {}, scripts: {} }

test('Только окна интерфейса и разрешённые HTTPS-сайты Steam', () => {
  expect(kind(main)).toBe('main')
  expect(kind(shared)).toBe('shared')
  expect(kind(store)).toBe('web')
  expect(kind(target('https://steamcommunity.com/market/'))).toBe('web')
  expect(kind(target('https://steambalance.cc/booster/viral'))).toBe('site')
  expect(kind(target('https://steambalance.cc/booster/catalogue'))).toBe('site')
  expect(kind({ ...main, title: 'Friends' })).toBeUndefined()
  for (const url of [
    'http://store.steampowered.com/',
    'https://store.steampowered.com.example.org/',
    'https://steamcommunity.com:8443/',
    'https://example.com/',
    'http://steambalance.cc',
    'https://steambalance.cc:8443/',
    'https://steambalance.cc.example.org/',
    'about:blank',
  ])
    expect(kind(target(url))).toBeUndefined()
})
test('Маршрутизация плагинов и выдача API обменов только Checkout', () => {
  const host = new Host(dummy)
  const session = (t: Target) => new Session(host, new Page(t), kind(t)!)
  expect(session(shared).plugins).toHaveLength(0)
  expect(session(main).plugins).toHaveLength(5)
  expect(
    session(main)
      .plugins.filter((plugin) => plugin.grantedCapabilities.includes('trades'))
      .map((plugin) => plugin.id),
  ).toEqual([checkout.id])
  expect(session(store).plugins.map((p) => p.id)).toEqual(['booster-addfunds'])
  expect(session(store).plugins.flatMap((p) => p.grantedCapabilities)).not.toContain('trades')
  expect(session(target('https://steamcommunity.com/')).plugins.map((p) => p.id)).toEqual([
    'booster-skins',
  ])
})
test('Права и API сверяются с локальным списком до запуска', () => {
  validate(checkout, checkout.id)
  for (const change of [
    { apiVersion: 2 },
    { allowedHosts: ['example.org'] },
    { grantedCapabilities: ['admin'] },
    { version: '../../other' },
    { id: 'other' },
    { subscribeTopics: ['*'] },
  ])
    expect(() => validate({ ...checkout, ...change }, checkout.id)).toThrow()
})
test('Пути конфигов и адреса сетевого моста ограничены', () => {
  expect(configName('order_uids')).toBe('order_uids')
  for (const name of ['../foo', '..', '/tmp/file', '', 'a'.repeat(100)])
    expect(() => configName(name)).toThrow()
  expect(netUrl('https://steambalance.cc/api/payments', checkout).hostname).toBe('steambalance.cc')
  for (const url of [
    'https://steambalance.cc:8443/api/payments',
    'https://evil.org/api/payments',
    'https://steambalance.cc/api/../file',
    'https://name@steambalance.cc/api/x',
    'http://steambalance.cc/api/x',
  ])
    expect(() => netUrl(url, checkout)).toThrow()
})
test('Мост игнорирует ложный токен, неизвестная операция получает отказ', async () => {
  const page = new Page(main)
  let code = ''
  page.evaluate = async (expr) => {
    code = expr
    return true
  }
  page.bind = async () => {}
  const session = new Session(new Host(dummy), page, 'main')
  await session.install()
  const token = JSON.parse(code.split('\n')[0].split('=')[1])._sec.frameworkToken
  code = ''
  const message = { pluginId: 'booster-framework', requestId: 101, op: 'get_setup_id', args: {} }
  page.onBinding!(JSON.stringify({ ...message, token: 'incorrect' }))
  await Bun.sleep(0)
  expect(code).toBe('')
  page.onBinding!(JSON.stringify({ ...message, token }))
  await Bun.sleep(0)
  expect(code).toContain('setupId')
  page.onBinding!(JSON.stringify({ ...message, token, op: 'forbidden-op' }))
  await Bun.sleep(0)
  expect(code).toContain('Operation unavailable')
})
test('Повторная проверка не затирает предыдущую версию, откат блокирует неудачную пару', () => {
  const first = switchTo({}, 'A'),
    next = switchTo(first, 'B')
  expect(switchTo(next, 'B')).toEqual(next)
  expect(revert(next)).toEqual({ current: 'A', blocked: 'B' })
  expect(() => revert(first)).toThrow()
})
test('Откат на диске проверяет SHA-256 и сохраняет рабочую версию при ошибке', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'sb-test-'))
  try {
    const cache = join(fixture, '.local')
    mkdirSync(join(fixture, 'src'))
    for (const name of ['update.ts', 'policy.json'])
      copyFileSync(join(root, 'src', name), join(fixture, 'src', name))
    const id = (c: string) => c.repeat(40) + '-' + c.repeat(40)
    const previous = id('a'),
      current = id('b')
    const manifest = { ...dummy, id: previous, hashes: {} as Record<string, string> }
    mkdirSync(join(cache, previous), { recursive: true })
    for (const name of ['booster-framework', ...Object.keys(policy)]) {
      const code = '// fixture ' + name
      manifest.hashes[name] = createHash('sha256').update(code).digest('hex')
      writeFileSync(join(cache, previous, name + '.js'), code)
    }
    writeFileSync(join(cache, previous, 'manifest.json'), JSON.stringify(manifest))
    const state = join(cache, 'state.json')
    writeFileSync(state, JSON.stringify({ current, previous }))
    const run = () =>
      Bun.spawnSync([process.execPath, '-e', 'import {rollback} from "./src/update";rollback()'], {
        cwd: fixture,
      })
    expect(run().exitCode).toBe(0)
    expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({ current: previous, blocked: current })
    writeFileSync(state, JSON.stringify({ current, previous }))
    writeFileSync(join(cache, previous, 'booster-checkout.js'), 'damaged')
    expect(run().exitCode).not.toBe(0)
    expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual({ current, previous })
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('Переключатель сохраняется только для того Steam-аккаунта, в котором его включили', async () => {
  const config = mkdtempSync(join(tmpdir(), 'sbl-test-trades-'))
  try {
    const page = new Page(main)
    let source = ''
    let account = '76561198000000001'
    page.bind = async () => {}
    page.evaluate = async (expr) => {
      if (expr.includes(']("getSteamId",undefined)')) return { steamId: account }
      source = expr
      return true
    }
    await new Session(new Host(dummy, config), page, 'main').install()
    const boot = source
      .split('window.__SB_PLUGIN_BOOT__=')
      .find((s) => s.startsWith(`{"id":"${checkout.id}",`))!
    const { token } = JSON.parse(boot.split('\n')[0])
    const send = async (op: string, args: object) => {
      page.onBinding!(JSON.stringify({ pluginId: checkout.id, token, requestId: 2, op, args }))
      await Bun.sleep(0)
      return source
    }
    const name = 'trade_auto_accept'
    expect(await send('config_read', { name })).toContain('enabled\\":false')
    expect(await send('trades_accept', {})).toContain('disabled')
    expect(await send('config_write', { name, data: { enabled: true } })).not.toContain('unavailable')
    expect(await send('config_read', { name })).toContain('enabled\\":true')
    account = '76561198000000002'
    expect(await send('config_read', { name })).toContain('enabled\\":false')
    expect(await send('trades_accept', {})).toContain('disabled')
  } finally {
    rmSync(config, { force: true, recursive: true })
  }
})
