import type { Permissions } from './permissions'
import type { SiteCall } from './site'

export const confirmationMs = 35_000
export function promptText(call: SiteCall, guards: Permissions['guards']) {
  switch (call.method) {
    case 'purchaseKey':
      if (!guards.confirmPurchase) return
      return (
        'Создать заказ на ключ № ' +
        call.itemId +
        ' в SteamBalance для текущего аккаунта? Плагин передаст сервису логин и почту Steam. Оплата выполняется отдельно.'
      )
    case 'activateKey':
      if (!guards.confirmActivation) return
      return 'Активировать ключ со страницы SteamBalance на текущем аккаунте Steam? Активацию нельзя отменить.'
    case 'setTradeAutoAccept':
      if (!guards.confirmTradeSetting) return
      return call.enabled
        ? 'Включить автоматическое принятие обменов по заказам SteamBalance для текущего аккаунта?'
        : 'Отключить автоматическое принятие обменов SteamBalance для текущего аккаунта?'
  }
}

export async function confirmAction(text: string) {
  const child = Bun.spawn(
    [
      '/usr/bin/zenity',
      '--question',
      '--no-markup',
      '--default-cancel',
      '--title=SteamBalance Linux',
      '--timeout=28',
      '--text=' + text,
    ],
    { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
  )
  const timer = setTimeout(() => child.kill(), 29000)
  try {
    return (await child.exited) === 0
  } finally {
    clearTimeout(timer)
  }
}

// SharedJSContext owns the friends UI. AddPendingText only changes the draft,
// and the site's own clipboard fallback handles clients without this API.
export async function draftForFriend(steamId: string, text: string, account: string) {
  const { g_FriendsUIApp: app, SteamClient } = window as any
  const store = app?.FriendStore
  const available = () =>
    store?.friends_list_ready &&
    String(store.self?.steamid64) === account &&
    !app.ParentalStore?.BIsFriendsBlocked?.() &&
    store.all_friends?.find(
      (f: any) => f.is_friend === true && !f.is_blocked && String(f.steamid64) === steamId,
    )
  const friend = available()
  if (
    !friend ||
    !Number.isSafeInteger(friend.accountid) ||
    !SteamClient?.Messaging?.PostMessage ||
    !app.ChatStore?.GetFriendChat
  )
    return { ok: false }
  const id = friend.accountid
  SteamClient.Messaging.PostMessage('FriendsUI', 'OpenFriendChat', JSON.stringify({ accountid: id }))
  for (let i = 0; i < 30; i++) {
    if (available()?.accountid !== id) break
    const chat = app.ChatStore.GetFriendChat(id, false)
    const views = chat?.m_rgChatViews?.filter(
      (view: any) => view.chat === chat && view.GetVisibilityState?.() >= 2,
    )
    if (views?.length === 1) {
      const view = views[0]
      if (view.text_entry !== '' || typeof view.AddPendingText !== 'function') break
      view.AddPendingText(text)
      return { ok: view.text_entry === text }
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return { ok: false }
}
