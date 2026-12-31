import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { save } from './update'

const fileLimit = 256 * 1024
const quota = 4 * 1024 * 1024
const marker = 'sbl-aes-gcm-v1'

export function configName(name: string) {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(name)) throw Error('Недопустимое имя')
  return name
}

// The key stays outside plugin namespaces. Existing JSON files remain readable
// until the next write. Bind each encrypted record to its plugin and filename.
export class Configs {
  constructor(readonly dir: string) {}
  private key(create: boolean) {
    const file = join(this.dir, '.storage-key')
    if (create && !existsSync(file)) writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 })
    const key = readFileSync(file)
    if (key.length !== 32) throw Error('Повреждён ключ конфигурации')
    return key
  }
  read(file: string, strict = false) {
    try {
      if (statSync(file).size > fileLimit) throw Error('Слишком большой файл конфигурации')
      const value = JSON.parse(readFileSync(file, 'utf8'))
      if (value?.format !== marker) return value
      const bytes = Buffer.from(value.data, 'base64')
      if (bytes.length < 28) throw Error('Повреждён файл конфигурации')
      const cipher = createDecipheriv('aes-256-gcm', this.key(false), bytes.subarray(0, 12))
      cipher.setAAD(Buffer.from(basename(file)))
      cipher.setAuthTag(bytes.subarray(12, 28))
      return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString())
    } catch (error) {
      // The trade poller must distinguish an unreadable history from an empty one.
      if (strict && existsSync(file)) throw error
      return null
    }
  }
  write(plugin: string, file: string, value: unknown) {
    mkdirSync(this.dir, { mode: 0o700, recursive: true })
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key(true), iv)
    cipher.setAAD(Buffer.from(basename(file)))
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
    const record = {
      format: marker,
      data: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64'),
    }
    let size = Buffer.byteLength(JSON.stringify(record, null, 2))
    if (size > fileLimit) throw Error('Слишком большой файл конфигурации')
    for (const entry of readdirSync(this.dir)) {
      if (entry.startsWith(plugin + '-') && entry.endsWith('.json') && entry !== basename(file))
        size += statSync(join(this.dir, entry)).size
    }
    if (size > quota) throw Error('Превышена квота плагина')
    save(file, record)
  }
}

// Persistent IDs are optional. Never use a hardware ID or an account identifier.
export function setupId(directory: string, mode?: 'persistent' | 'session') {
  const file = join(directory, 'identity.json')
  if (mode === 'session') {
    save(file, { persistent: false })
    return crypto.randomUUID()
  }
  if (existsSync(file)) {
    const settings = JSON.parse(readFileSync(file, 'utf8'))
    if (
      settings?.persistent === true &&
      typeof settings.id === 'string' &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(settings.id)
    )
      return settings.id as string
  }
  const id = crypto.randomUUID()
  if (mode === 'persistent') save(file, { persistent: true, id })
  return id
}
