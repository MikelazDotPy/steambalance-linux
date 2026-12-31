import { fullPermissions } from '../src/permissions'
import { test, expect } from 'bun:test'
import { join } from 'node:path'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { runInNewContext } from 'node:vm'
import { checkFramework } from '../src/compat'
import { delegateNames } from '../src/site'
import { netOptions, request } from '../src/net'
import { Configs, setupId } from '../src/configs'
import { validate } from '../src/update'
import policy from '../src/policy.json'
import { installTitleController } from '../src/windows'

const checkout = { id: 'booster-checkout', version: '1.0.0', ...policy['booster-checkout'] }
const host = {
  permissions: fullPermissions(),
  setupId: 'fixture',
  build: { id: 'fixture', version: '1.0.0', plugins: [checkout], hashes: {}, scripts: {} },
}
const url = 'https://steambalance.cc/api/test?hello=world'
test('Перестановка и сокращение прав совместимы, новые права или неизвестные вызовы требуют обновления', () => {
  validate(
    { ...checkout, grantedCapabilities: checkout.grantedCapabilities.toReversed(), subscribeTopics: [] },
    checkout.id,
  )
  expect(() => validate({ ...checkout, subscribeTopics: ['other'] }, checkout.id)).toThrow()
  const source = delegateNames.join(',') + '.call("net_fetch",{})'
  expect(checkFramework(source).calls).toEqual(['net_fetch'])
  expect(() => checkFramework(source + ".call( 'unknown', {})")).toThrow('unknown')
  expect(() => checkFramework(source.replace('keysActivate', ''))).toThrow('keysActivate')
})
test('Сетевые параметры и тайм-ауты учитываются без подмены идентификации и cookie', () => {
  const { headers, timeoutMs, method } = netOptions(
    {
      url,
      headers: {
        Accept: 'text/plain',
        'Content-Type': 'text/plain',
        'If-None-Match': 'tag',
        'X-BOOSTER-uuid': 'spoof',
        'User-Agent': 'spoof',
        cookie: 'invalid',
        host: 'example.com',
        authorization: 'no',
      },
      timeoutMs: 15000,
    },
    host,
  )
  expect(timeoutMs).toBe(9000)
  expect(method).toBe('GET')
  expect(headers.get('accept')).toBe('text/plain')
  expect(headers.get('x-booster-uuid')).toBe('fixture')
  expect(headers.get('user-agent')).not.toBe('spoof')
  expect(headers.get('if-none-match')).toBe('tag')
  for (const name of ['cookie', 'host', 'authorization']) expect(headers.has(name)).toBe(false)
  expect(netOptions({ url, timeoutMs: 700 }, host).timeoutMs).toBe(700)
  expect(() => netOptions({ url, headers: { Accept: 'bad\r\nx: t' } }, host)).toThrow()
  expect(() => netOptions({ url, method: 'DELETE' }, host)).toThrow()
})
test('Сеть передаёт тело и 3xx с Location без перехода. Слишком большие ответы отклоняются', async () => {
  let sends = 0
  const send = async (target: URL, options: RequestInit) => {
    sends++
    expect(target.href).toBe(url)
    expect(options.method).toBe('POST')
    expect(options.body).toBe('answer=42')
    expect(options.redirect).toBe('manual')
    return new Response('body', {
      status: 302,
      headers: { location: '/next', 'set-cookie': 'private', etag: 'version' },
    })
  }
  const result = await request(
    { url, method: 'POST', body: 'answer=42' },
    checkout,
    host,
    send as unknown as typeof fetch,
  )
  expect(sends).toBe(1)
  expect(result).toMatchObject({
    ok: false,
    status: 302,
    body: 'body',
    headers: { location: '/next', etag: 'version' },
  })
  expect(result.headers).not.toHaveProperty('set-cookie')
  await expect(
    request(
      { url },
      checkout,
      host,
      (async () => new Response('x'.repeat(4 * 1024 * 1024 + 1))) as unknown as typeof fetch,
    ),
  ).rejects.toThrow()
})

test('Конфиги читают прежний JSON, новые записи зашифрованы и привязаны к файлу', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbl-storage-'))
  try {
    const configs = new Configs(dir)
    const file = join(dir, 'checkout-settings.json'),
      other = join(dir, 'checkout-other.json')
    expect(configs.read(file)).toBeNull()
    writeFileSync(file, '{"old":1}')
    expect(configs.read(file)).toEqual({ old: 1 })
    configs.write('checkout', file, { secret: 'sensitive-value' })
    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain('sensitive-value')
    expect(new Configs(dir).read(file)).toEqual({ secret: 'sensitive-value' })
    writeFileSync(other, raw)
    expect(configs.read(other)).toBeNull()
    expect(() => configs.read(other, true)).toThrow()
    writeFileSync(other, '{')
    expect(configs.read(other)).toBeNull()
    expect(setupId(dir)).not.toBe(setupId(dir))
    const id = setupId(dir, 'persistent')
    expect(setupId(dir)).toBe(id)
    expect(setupId(dir, 'persistent')).toBe(id)
    setupId(dir, 'session')
    expect(setupId(dir)).not.toBe(id)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('Внешнее окно возвращает исходный заголовок при смене вкладки и выгрузке', () => {
  let channel: any
  const win = { document: { title: 'Steam' }, outerWidth: 400, outerHeight: 500, screenX: 1, screenY: 2 }
  const store = {
    m_nActiveWebpageRequestID: 1,
    m_rgWebPageRequests: [{ requestid: 1 }, { requestid: 2 }],
  }
  const window: any = {
    MainWindowBrowserManager: { m_tabbedBrowserStore: store },
    g_PopupManager: { m_mapPopups: new Map([['TabbedPopupBrowser_uid0', { m_popup: win }]]) },
  }
  let tick = () => {}
  const context = {
    window,
    BroadcastChannel: class {
      constructor() {
        channel = this
      }
      postMessage() {}
      close() {}
    },
    setInterval: (fn: () => void) => {
      tick = fn
    },
    clearInterval: () => {},
  }
  runInNewContext('(' + installTitleController.toString() + ')("applyTitle")', context)
  channel.onmessage({
    data: { kind: 'external-window-state', ourRequestIds: [{ reqId: 1, title: 'Оплата' }] },
  })
  expect(win.document.title).toBe('Оплата')
  expect(window.applyTitle({ title: 'Чужое', geometry: { x: 1, y: 2, w: 400, h: 500 } }).ok).toBe(false)
  expect(window.applyTitle({ title: 'Оплата', geometry: { x: 1, y: 2, w: 400, h: 500 } }).ok).toBe(true)
  store.m_nActiveWebpageRequestID = 2
  tick()
  expect(win.document.title).toBe('Steam')
  store.m_nActiveWebpageRequestID = 1
  tick()
  window.__sb_relay_teardown()
  expect(win.document.title).toBe('Steam')
  expect(window.applyTitle).toBeUndefined()
})

test('Запрет GET и POST действует до отправки и независимо для каждого метода', async () => {
  for (const method of ['GET', 'POST']) {
    const permissions = fullPermissions()
    permissions.native[method === 'GET' ? 'netGet' : 'netPost'] = false
    let sends = 0
    const send = (async () => {
      sends++
      return new Response('ok')
    }) as unknown as typeof fetch
    await expect(request({ url, method }, checkout, { ...host, permissions }, send)).rejects.toThrow()
    expect(sends).toBe(0)
    await request(
      { url, method: method === 'GET' ? 'POST' : 'GET' },
      checkout,
      { ...host, permissions },
      send,
    )
    expect(sends).toBe(1)
  }
})
