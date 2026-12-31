import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { checkFramework } from './compat'
import { createHash } from 'node:crypto'
import policy from './policy.json'

export const root = resolve(import.meta.dir, '..')
export const home = join(root, '.local')
export type Plugin = {
  id: string
  version: string
  apiVersion: number
  contextKinds: string[]
  urlPatterns: string[]
  grantedCapabilities: string[]
  allowedHosts?: string[]
  subscribeTopics?: string[]
  required?: boolean
}
export type Release = { id: string; version: string; plugins: Plugin[]; hashes: Record<string, string> }
export type Build = Release & { scripts: Record<string, string> }
type State = { current?: string; previous?: string; blocked?: string }
const statePath = join(home, 'state.json')
const ids = Object.keys(policy)
const repos = ['booster-framework', 'booster-plugins']
const url = (name: string) => 'https://github.com/STEAMBALANCE/' + name + '.git'
const sha = (data: string) => createHash('sha256').update(data).digest('hex')
const validVersion = /^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

export function save(path: string, value: unknown) {
  const temp = path + '.' + crypto.randomUUID()
  writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' })
  renameSync(temp, path)
}
export function state(): State {
  return existsSync(statePath) ? json(statePath) : {}
}
export function validate(meta: Plugin, expected: string) {
  const { id, version, ...rest } = meta
  const limit = policy[expected as keyof typeof policy] as Omit<Plugin, 'id' | 'version'>
  // Manifest arrays are sets. A reorder or dropping an unused permission
  // should not prevent an otherwise compatible upgrade.
  const allowed = (values: string[] | undefined, ceiling: string[] = []) =>
    Array.isArray(values) &&
    values.every((value) => ceiling.includes(value)) &&
    new Set(values).size === values.length
  if (
    id !== expected ||
    !ids.includes(id) ||
    typeof version !== 'string' ||
    !validVersion.test(version) ||
    Object.keys(rest).some(
      (k) =>
        ![
          'apiVersion',
          'contextKinds',
          'urlPatterns',
          'grantedCapabilities',
          'allowedHosts',
          'subscribeTopics',
          'required',
        ].includes(k),
    ) ||
    (rest.required !== undefined && typeof rest.required !== 'boolean') ||
    rest.apiVersion !== limit.apiVersion ||
    !allowed(rest.contextKinds, limit.contextKinds) ||
    rest.contextKinds.length === 0 ||
    !allowed(rest.urlPatterns, limit.urlPatterns) ||
    (rest.contextKinds.includes('web') && !rest.urlPatterns.length) ||
    !allowed(rest.grantedCapabilities, limit.grantedCapabilities) ||
    !allowed(rest.allowedHosts ?? [], limit.allowedHosts) ||
    (rest.grantedCapabilities.includes('net') && !rest.allowedHosts?.length) ||
    !allowed(rest.subscribeTopics ?? [], limit.subscribeTopics)
  )
    throw Error(
      'Несовместимый API или изменились разрешения ' + expected + '. Проверьте src/policy.json.',
    )
}
export function load(id = state().current): Build {
  if (!id || !/^[a-f0-9]{40}-[a-f0-9]{40}$/.test(id))
    throw Error('Нет сборки. Выполните ./steambalance update')
  const dir = join(home, id)
  const release: Release = json(join(dir, 'manifest.json'))
  if (id !== release.id || !validVersion.test(release.version) || release.plugins.length !== ids.length)
    throw Error('Повреждён манифест')
  ids.forEach((name, i) => validate(release.plugins[i], name))
  const scripts: Record<string, string> = {}
  for (const name of [repos[0], ...ids]) {
    const script = readFileSync(join(dir, name + '.js'), 'utf8')
    if (sha(script) !== release.hashes[name]) throw Error('Нарушена целостность ' + name)
    scripts[name] = script
  }
  return { ...release, scripts }
}
function run(cmd: string[], cwd: string, timeout = 30000) {
  const p = Bun.spawnSync(cmd, {
    cwd,
    timeout,
    env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_TERMINAL_PROMPT: '0', LANG: 'C.UTF-8' },
  })
  if (p.exitCode !== 0 || p.signalCode)
    throw Error(
      cmd[0] + ' ' + cmd[1] + ': ' + (p.stderr.toString().slice(-600) || 'ошибка или тайм-аут'),
    )
  return p.stdout.toString().trim()
}
function build(work: string, id: string, repair: boolean) {
  const checked = (name: string) => {
    const path = join(work, name)
    if (realpathSync(path) !== path) throw Error('Ссылка в сборке: ' + name)
    return path
  }
  const version = json(checked('booster-framework/package.json')).version
  if (!validVersion.test(version)) throw Error('Неизвестный формат версии')
  const lock = Bun.JSONC.parse(readFileSync(join(root, 'locks/plugins.lock'), 'utf8')) as any
  const packages = 'booster-plugins/packages/'
  for (const name of ids) {
    const pkg = json(checked(packages + name + '/package.json'))
    if (!validVersion.test(pkg.version)) throw Error('Недопустимая версия ' + name)
    lock.workspaces['packages/' + name].version = pkg.version
  }
  save(join(work, 'booster-plugins/bun.lock'), lock)
  writeFileSync(
    join(work, 'booster-framework/bun.lock'),
    readFileSync(join(root, 'locks/framework.lock')),
    { flag: 'wx' },
  )
  run(['bash', join(root, 'src/build.sh'), work, process.execPath, version], work, 180000)
  const out = mkdtempSync(join(home, '.bundles-'))
  try {
    const release: Release = { id, version, plugins: [], hashes: {} }
    function bundle(name: string, file: string) {
      const code = readFileSync(checked(file), 'utf8')
      if (!code.trim() || code.length > 8_000_000) throw Error('Недопустимый размер ' + name)
      new Function(code) // parse only
      release.hashes[name] = sha(code)
      writeFileSync(join(out, name + '.js'), code)
    }
    bundle('booster-framework', 'booster-framework/out/booster-framework.js')
    for (const name of ids) {
      const v = lock.workspaces['packages/' + name].version
      const stem = packages + name + '/out/' + name + '-' + v
      const meta = json(checked(stem + '.meta.json'))
      validate(meta, name)
      if (meta.version !== v) throw Error('Не совпадает версия ' + name)
      release.plugins.push(meta)
      bundle(name, stem + '.js')
    }
    save(join(out, 'manifest.json'), release)
    const dest = join(home, id)
    const broken = dest + '.corrupt-' + crypto.randomUUID()
    if (repair) renameSync(dest, broken)
    try {
      renameSync(out, dest)
    } catch (e) {
      if (repair) renameSync(broken, dest)
      throw e
    }
  } finally {
    rmSync(out, { force: true, recursive: true })
  }
}
export function switchTo(old: State, id: string): State {
  return old.current === id ? old : { current: id, previous: old.current }
}
export function revert(old: State): State {
  if (!old.previous) throw Error('Нет предыдущей сборки')
  return { current: old.previous, blocked: old.current }
}
export function rollback() {
  const next = revert(state())
  const build = load(next.current)
  save(statePath, next)
  return build
}
// Never run downloaded code in the loader's own JS process. Only the candidate
// framework, the loader source and the synthetic test are visible in this sandbox.
export function verifyFramework(build: Build) {
  const output = run(
    [
      'bash',
      join(root, 'src/verify.sh'),
      root,
      process.execPath,
      join(home, build.id, 'booster-framework.js'),
      build.version,
    ],
    root,
    12000,
  )
  if (!output.endsWith('fixture-ok')) throw Error('Фреймворк не прошёл проверку моста')
}

export function update(force = false) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const old = state()
  const heads = repos.map(
    (repo) =>
      run(['git', 'ls-remote', '--exit-code', url(repo), 'refs/heads/main'], home, 12000).split(/\s/)[0],
  )
  if (!heads.every((x) => /^[a-f0-9]{40}$/.test(x))) throw Error('Неизвестный Git SHA')
  const id = heads.join('-')
  if (!force && old.blocked === id) return load()
  const dir = join(home, id)
  let result: Build
  if (existsSync(dir)) {
    try {
      result = load(id)
    } catch {
      // Only replace the bad cache once a new build is ready.
      rebuild(id, heads, true)
      result = load(id)
    }
  } else {
    rebuild(id, heads, false)
    result = load(id)
  }
  checkFramework(result.scripts[repos[0]])
  if (force || old.current !== id) verifyFramework(result)
  save(statePath, switchTo(old, id))
  return result
}
function rebuild(id: string, heads: string[], repair: boolean) {
  console.log('Сборка STEAMBALANCE', ...heads.map((x) => x.slice(0, 8)))
  const work = mkdtempSync(join(home, '.src-'))
  try {
    repos.forEach((name, i) => {
      run(['git', 'clone', '--quiet', '--depth=1', '--branch', 'main', url(name), name], work, 60000)
      if (run(['git', 'rev-parse', 'HEAD'], join(work, name)) !== heads[i])
        throw Error('Ветка изменилась во время сборки')
    })
    build(work, id, repair)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
