import { siteOrigin } from './site'

export const port = 16843
export type Target = { id: string; type: string; title: string; url: string }
export type Kind = 'main' | 'shared' | 'web' | 'site'
export function kind(t: Target): Kind | undefined {
  if (t.type !== 'page' || !URL.canParse(t.url)) return
  const u = new URL(t.url)
  if (t.title === 'SharedJSContext' && u.hostname === 'steamloopback.host' && u.protocol === 'https:')
    return 'shared'
  if (
    t.title === 'Steam' &&
    u.protocol === 'about:' &&
    u.pathname === 'blank' &&
    u.searchParams.has('createflags')
  )
    return 'main'
  if (
    ['https://store.steampowered.com', 'https://steamcommunity.com'].includes(u.origin) &&
    u.protocol === 'https:'
  )
    return 'web'
  if (u.protocol === 'https:' && u.origin === siteOrigin && !u.username && !u.password) return 'site'
}
export function listening() {
  const check = Bun.spawnSync(['/usr/bin/ss', '-H', '-ltnp', 'sport = :' + port])
  if (check.exitCode !== 0) throw Error('Ошибка проверки ss')
  const rows = check.stdout.toString().trim()
  if (!rows) return false
  if (
    rows.includes('\n') ||
    rows.split(/\s+/)[3] !== '127.0.0.1:' + port ||
    !rows.includes('"steamwebhelper"')
  )
    throw Error('Порт занят другим процессом или доступен за пределами localhost')
  return true
}
export async function targets(): Promise<Target[]> {
  const r = await fetch('http://127.0.0.1:' + port + '/json/list', {
    redirect: 'error',
    signal: AbortSignal.timeout(2500),
  })
  if (!r.ok) throw Error('DevTools недоступен')
  return ((await r.json()) as Target[]).filter((t) => /^[a-f0-9-]{8,64}$/i.test(t.id))
}
export class Page {
  private socket!: WebSocket
  private next = 0
  private backgroundTargets = new Set<string>()
  private pending = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void }>()
  private frameId?: string
  private context?: number
  private unique?: string
  onBinding?: (s: string) => void
  get closed() {
    return !this.socket || this.socket.readyState >= 2
  }
  constructor(readonly target: Target) {}
  async open() {
    const target = this.target
    this.socket = new WebSocket('ws://127.0.0.1:' + port + '/devtools/page/' + target.id)
    this.socket.onclose = () => {
      for (const call of this.pending.values()) call.reject(Error('Окно закрыто'))
      this.pending.clear()
    }
    this.socket.onmessage = (e) => {
      const { id, result, error, method, params: p } = JSON.parse(e.data as string)
      if (id) {
        const call = this.pending.get(id)
        this.pending.delete(id)
        if (error) call?.reject(Error('CDP: ' + error.code))
        else call?.resolve(result)
      } else if (
        method === 'Runtime.executionContextCreated' &&
        p.context.auxData?.isDefault &&
        p.context.auxData.frameId === this.frameId &&
        !this.context
      ) {
        this.context = p.context.id
        this.unique = p.context.uniqueId
      } else if (
        method === 'Runtime.executionContextsCleared' ||
        (method === 'Runtime.executionContextDestroyed' && p.executionContextId === this.context)
      ) {
        this.close()
      } else if (
        method === 'Runtime.bindingCalled' &&
        p.name === '__sb_native' &&
        p.executionContextId === this.context
      ) {
        this.onBinding?.(p.payload)
      }
    }

    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => fail(Error('Тайм-аут CDP')), 4000)
      this.socket.onopen = () => {
        clearTimeout(timer)
        ok()
      }
      this.socket.onerror = () => {
        clearTimeout(timer)
        fail(Error('Ошибка подключения CDP'))
      }
    })
    const { frameTree } = await this.send('Page.getFrameTree')
    this.frameId = frameTree?.frame?.id
    if (!this.frameId) throw Error('Нет верхнего фрейма страницы')
    await this.send('Runtime.enable')
    if (!this.unique) throw Error('Нет контекста страницы')
  }
  private send(method: string, params: object = {}, timeout = 6000): Promise<any> {
    if (this.closed) return Promise.reject(Error('Окно закрыто'))
    const id = ++this.next
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(Error('Тайм-аут ' + method))
      }, timeout)
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer)
          resolve(r)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }
  async createBackgroundTarget(url: string) {
    const { targetId } = await this.send('Target.createTarget', { url, background: true })
    if (typeof targetId !== 'string' || !/^[a-f0-9-]{8,64}$/i.test(targetId)) {
      throw Error('Steam не вернул идентификатор вкладки')
    }
    this.backgroundTargets.add(targetId)
    return targetId
  }
  async closeTarget(targetId: string) {
    try {
      return await this.send('Target.closeTarget', { targetId })
    } finally {
      this.backgroundTargets.delete(targetId)
    }
  }
  async closeBackgroundTargets() {
    await Promise.allSettled([...this.backgroundTargets].map((id) => this.closeTarget(id)))
  }
  bind() {
    return this.send('Runtime.addBinding', { name: '__sb_native', executionContextId: this.context })
  }
  async evaluate(expression: string, promiseTimeout?: number) {
    const r = await this.send(
      'Runtime.evaluate',
      {
        expression,
        uniqueContextId: this.unique,
        returnByValue: true,
        silent: true,
        awaitPromise: promiseTimeout !== undefined,
      },
      promiseTimeout,
    )
    if (r.exceptionDetails)
      throw Error(
        'Ошибка JS: ' +
          r.exceptionDetails.exception?.className +
          ' строка ' +
          r.exceptionDetails.lineNumber,
      )
    return r.result.value
  }
  close() {
    this.socket?.close()
  }
}
