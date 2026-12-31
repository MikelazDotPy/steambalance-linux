import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { home, load, rollback, root, state, update, verifyFramework, type Build } from './update'
import { kind, listening, Page, port, targets } from './cdp'
import { inspect, runHost } from './runtime'
import { checkFramework } from './compat'
import { patchCheckoutPopup } from './popup-compat'
import { readPermissions, effectiveSite, setIdentityMode } from './permissions'
import { siteTimeouts } from './site'

const action = process.argv[2] ?? 'start'
const flags = process.argv.slice(3)
const unit = 'steambalance-linux.service'
const steam = '/usr/bin/steam'
const launcher = join(root, 'steambalance')
const desktop = 'steambalance-linux.desktop'
const apps = join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'applications')
const auto = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'autostart')
const systemctl = ['systemctl', '--user']
const ok = (cmd: string[]) => Bun.spawnSync(cmd, { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
const active = () => ok([...systemctl, 'is-active', '--quiet', unit])
const running = () => ok(['pgrep', '-u', String(process.getuid!()), '-x', 'steam'])
function notify(message: string) {
  console.log(message)
  if (flags.includes('--desktop')) ok(['notify-send', 'SteamBalance Linux', message])
}
function shortcut(dir: string, enable: boolean) {
  const path = join(dir, desktop)
  const marker = 'X-SteamBalance-Launcher=' + launcher
  if (existsSync(path) && !readFileSync(path, 'utf8').split('\n').includes(marker))
    throw Error('Уже существует другой ярлык ' + path)
  if (!enable) {
    if (existsSync(path)) unlinkSync(path)
    return
  }
  if (/["\\%$\x60\n\r]/.test(launcher)) throw Error('Недопустимый путь к ярлыку')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path,
    [
      '[Desktop Entry]',
      'Type=Application',
      'Name=SteamBalance Linux',
      'Comment=Steam с оригинальными плагинами SteamBooster',
      'Icon=steam',
      'Exec="' + launcher + '" start --desktop',
      'Terminal=false',
      'Categories=Game;',
      marker,
      '',
    ].join('\n'),
  )
  console.log(path)
}
function describe(build: Build) {
  console.log(
    'Framework',
    build.version,
    '·',
    build.id
      .split('-')
      .map((x) => x.slice(0, 8))
      .join(' / '),
  )
  for (const p of build.plugins) console.log(' ', p.id, p.version)
}
async function status() {
  describe(load())
  console.log('Автозапуск:', existsSync(join(auto, desktop)) ? 'вкл' : 'выкл')
  console.log(
    'Загрузчик:',
    active() || !ok(['flock', '-n', join(home, 'instance.lock'), 'true']) ? 'работает' : 'остановлен',
  )
  if (!listening()) return
  const t = (await targets()).find((t) => kind(t) === 'main')
  if (!t) return
  const page = new Page(t)
  try {
    await page.open()
    const { button, plugins, siteReady, siteEnabled } = await page.evaluate(inspect)
    console.log('Кнопка «Пополнить»:', button ? 'видна' : 'не найдена')
    console.log('Инициализировано плагинов:', plugins.filter((p: any) => p.ok).length)
    console.log('Мост сайта SteamBalance:', !siteEnabled ? 'отключён' : siteReady ? 'готов' : 'не готов')
  } finally {
    page.close()
  }
}
async function ensureSteam(signal: AbortSignal) {
  if (listening()) return
  if (running()) {
    if (
      !flags.includes('--desktop') ||
      !ok([
        'zenity',
        '--question',
        '--title=SteamBalance Linux',
        '--text=Для подключения нужен перезапуск Steam с локальной отладкой. Сохрани игру и закрой её перед продолжением. Перезапустить Steam?',
      ])
    )
      throw Error('Закрой Steam через его меню и снова запусти SteamBalance Linux.')
    if (ok(['pgrep', '-u', String(process.getuid!()), '-x', 'reaper|GameThread']))
      throw Error('Сначала закрой игру')
    Bun.spawn([steam, '-shutdown'], { stdout: 'ignore', stderr: 'ignore' }).unref()
    for (let i = 0; i < 60 && running() && !signal.aborted; i++) await Bun.sleep(1000)
    if (running() || signal.aborted) throw Error('Steam не завершился')
  }
  if (
    !ok([
      'systemd-run',
      '--user',
      '--quiet',
      '--collect',
      '--property=StandardOutput=null',
      '--property=StandardError=null',
      steam,
      '-cef-enable-debugging',
      '-devtools-port=' + port,
    ])
  )
    throw Error('Не удалось запустить Steam')
  for (let i = 0; i < 120 && !signal.aborted; i++) {
    await Bun.sleep(1000)
    if (listening()) return
  }
  throw Error('Steam не открыл локальный порт ' + port)
}
function selectBuild() {
  if (!flags.includes('--offline')) {
    try {
      return update()
    } catch (e) {
      if (!state().current) throw e
      console.warn((e as Error).message)
      notify('Не удалось обновить плагины. Использую локальную сборку.')
    }
  }
  try {
    return load()
  } catch (e) {
    if (!state().previous) throw e
    notify('Кэш повреждён. Возвращаю предыдущую сборку.')
    return rollback()
  }
}
async function run() {
  const controller = new AbortController()
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => controller.abort())
  const permissions = readPermissions()
  const build = selectBuild()
  describe(build)
  if (controller.signal.aborted) return
  await ensureSteam(controller.signal)
  try {
    await runHost(build, controller.signal, permissions)
  } catch (e) {
    if (controller.signal.aborted || !state().previous || !listening()) throw e
    notify('Ошибка запуска плагинов. Возвращаю предыдущую сборку.')
    await runHost(rollback(), controller.signal, permissions)
  }
}
async function main() {
  switch (action) {
    case 'install':
      describe(update())
      shortcut(apps, true)
      break
    case 'autostart':
      if (!['on', 'off'].includes(flags[0])) throw Error('autostart on или autostart off')
      shortcut(auto, flags[0] === 'on')
      break
    case 'uninstall':
      if (active() && !ok([...systemctl, 'stop', unit])) throw Error('Ошибка остановки')
      shortcut(auto, false)
      shortcut(apps, false)
      console.log('Ярлыки удалены. Кэш и настройки сохранены. Для отключения порта перезапусти Steam.')
      break
    case 'start':
      readPermissions()
      if (active()) {
        if (listening())
          Bun.spawn([steam, 'steam://open/main'], { stdout: 'ignore', stderr: 'ignore' }).unref()
        console.log('Загрузчик уже запущен')
        break
      }
      if (
        !ok([
          'systemd-run',
          '--user',
          '--quiet',
          '--collect',
          '--unit=' + unit,
          '--property=TimeoutStopSec=15',
          launcher,
          'run',
          ...flags.filter((f) => ['--desktop', '--offline'].includes(f)),
        ])
      )
        throw Error('Не удалось запустить ' + unit)
      console.log('Запускаю SteamBalance Linux. Проверка: ./steambalance status')
      break
    case 'run':
      await run()
      break
    case 'stop':
      if (active() && !ok([...systemctl, 'stop', unit])) throw Error('Ошибка остановки')
      console.log('Для закрытия порта отладки выйди из Steam.')
      break
    case 'identity': {
      const mode = flags[0]
      if (mode !== 'persistent' && mode !== 'session') throw Error('identity persistent или session')
      setIdentityMode(mode === 'persistent')
      console.log(
        'Идентификатор со следующего запуска:',
        mode === 'persistent' ? 'постоянный' : 'на один сеанс',
      )
      break
    }
    case 'permissions': {
      const config = readPermissions()
      console.log('Разрешения при следующем запуске с учётом зависимостей')
      console.log(JSON.stringify({ ...config, site: effectiveSite(config) }, null, 2))
      break
    }
    case 'audit': {
      const site = effectiveSite(readPermissions())
      const build = load()
      describe(build)
      const source = build.scripts['booster-framework']
      const { calls, delegates } = checkFramework(source)
      verifyFramework(build)
      console.log('Проверка моста в изоляции пройдена. Steam и оформление заказа имитировались.')
      console.log('Распознаны вызовы фреймворка:', calls.length, calls.join(', '))
      console.log('Обработчики главного окна:', delegates.join(', '))
      console.log(
        'Разрешённые методы сайта при следующем запуске:',
        Object.keys(siteTimeouts)
          .filter((key) => site[key as keyof typeof site])
          .join(', ') || 'нет',
      )
      console.log(
        'Поправка фокуса Linux:',
        patchCheckoutPopup(source).applied ? 'применима' : 'не подходит',
      )
      break
    }
    case 'status':
      await status()
      break
    case 'update':
      describe(update(true))
      break
    case 'rollback':
      describe(rollback())
      break
    default:
      throw Error(
        'Команды: install, start [--offline], run, status, audit, permissions, identity persistent|session, stop, update, rollback, autostart on|off, uninstall',
      )
  }
}
try {
  await main()
} catch (e) {
  notify((e as Error).message)
  process.exitCode = 1
}
