// The upstream Windows relay polls focus before the Linux window manager has
// finished showing the native popup. Keep this compatibility adjustment local.
const checkoutPopup = 'booster-checkout__sb_topup'

type PopupState = {
  visible: boolean
  lastStateChangeAt: number
  win: { document: { hidden: boolean; hasFocus(): boolean } }
  linuxFocus?: { shownAt: number; acquired: boolean; lostAt?: number }
}

export function checkoutVisible(entry: PopupState, now: number) {
  // Native visibility can lag behind ShowWindow, but a window hidden by the
  // window manager after that transition must not consume the next click.
  return entry.visible && (!entry.win.document.hidden || now - entry.lastStateChangeAt < 650)
}

export function checkoutShouldHide(entry: PopupState, now: number) {
  if (!entry.visible) return false
  let state = entry.linuxFocus
  if (!state || state.shownAt !== entry.lastStateChangeAt) {
    state = { shownAt: entry.lastStateChangeAt, acquired: false }
    entry.linuxFocus = state
  }
  const doc = entry.win.document
  if (!doc.hidden && doc.hasFocus()) {
    state.acquired = true
    state.lostAt = undefined
    return false
  }
  // An unfocused but visible new window must stay open so the user can click it.
  if (now - state.shownAt < 650 || (!state.acquired && !doc.hidden)) {
    state.lostAt = undefined
    return false
  }
  state.lostAt ??= now
  return now - state.lostAt >= 300
}

// Use the semantic shape of the compiled relay, not its minified symbol names.
// All three anchors must be unique; unknown upstream versions remain unmodified.
export function patchCheckoutPopup(source: string): { source: string; applied: boolean } {
  const name = JSON.stringify(checkoutPopup)
  const visible = '(' + checkoutVisible.toString() + ')'
  const hide = '(' + checkoutShouldHide.toString() + ')'
  const patches: [RegExp, (...args: string[]) => string][] = [
    [
      /if\(!([\w$]+)\.win\.document\.hasFocus\(\)\)([\w$]+)\(\1,([\w$]+)\.popupId,!0\)/g,
      (_, entry, hidePopup, msg) =>
        'if(' +
        msg +
        '.popupId===' +
        name +
        '?' +
        hide +
        '(' +
        entry +
        ',performance.now()):!' +
        entry +
        '.win.document.hasFocus())' +
        hidePopup +
        '(' +
        entry +
        ',' +
        msg +
        '.popupId,!0)',
    ],
    [
      /if\(performance\.now\(\)-([\w$]+)\.lastStateChangeAt<([\w$]+)\(\)\)return;if\(\1\.visible\)([\w$]+)\(\1,([\w$]+)\.popupId,!0\);else ([\w$]+)\(\1,\4\.popupId,\4\.x,\4\.y\)/g,
      (original, entry, _debounce, hidePopup, msg, showPopup) =>
        'if(' +
        msg +
        '.popupId===' +
        name +
        '){if(' +
        visible +
        '(' +
        entry +
        ',performance.now()))' +
        hidePopup +
        '(' +
        entry +
        ',' +
        msg +
        '.popupId,!0);else ' +
        showPopup +
        '(' +
        entry +
        ',' +
        msg +
        '.popupId,' +
        msg +
        '.x,' +
        msg +
        '.y);return}' +
        original,
    ],
    [
      /function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+),([\w$]+)\)\{if\(\2\.visible\)return;let ([\w$]+)=\2\.win\.SteamClient\?\.Window/g,
      (_, fn, entry, id, x, y, windowApi) =>
        'function ' +
        fn +
        '(' +
        [entry, id, x, y].join(',') +
        '){if(' +
        entry +
        '.visible){if(' +
        id +
        '!==' +
        name +
        '||' +
        visible +
        '(' +
        entry +
        ',performance.now()))return;' +
        entry +
        '.visible=!1}let ' +
        windowApi +
        '=' +
        entry +
        '.win.SteamClient?.Window',
    ],
  ]
  let patched = source
  for (const [pattern, replacement] of patches) {
    if ([...patched.matchAll(pattern)].length !== 1) return { source, applied: false }
    patched = patched.replace(pattern, replacement)
  }
  try {
    new Function(patched)
  } catch {
    return { source, applied: false }
  }
  return { source: patched, applied: true }
}
