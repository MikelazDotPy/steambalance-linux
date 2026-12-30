import { expect, test } from 'bun:test'
import { checkoutShouldHide, checkoutVisible, patchCheckoutPopup } from '../src/popup-compat'

function popup() {
  let focused = false
  const document = { hidden: true, hasFocus: () => focused }
  return {
    entry: { visible: true, lastStateChangeAt: 0, win: { document } },
    focus: (value: boolean) => {
      focused = value
    },
    document,
  }
}

test('В момент открытия не зависим от задержки фокуса и видимости Linux', () => {
  const { entry, document, focus } = popup()
  expect(checkoutVisible(entry, 50)).toBe(true)
  expect(checkoutShouldHide(entry, 150)).toBe(false)
  expect(checkoutShouldHide(entry, 600)).toBe(false)
  document.hidden = false
  expect(checkoutShouldHide(entry, 750)).toBe(false)
  expect(checkoutShouldHide(entry, 2000)).toBe(false)
  focus(true)
  expect(checkoutShouldHide(entry, 2100)).toBe(false)
  focus(false)
  expect(checkoutShouldHide(entry, 2200)).toBe(false)
  expect(checkoutShouldHide(entry, 2499)).toBe(false)
  expect(checkoutShouldHide(entry, 2500)).toBe(true)
})

test('Короткая потеря фокуса не закрывает окно, реальная потеря закрывает', () => {
  const { entry, document, focus } = popup()
  document.hidden = false
  focus(true)
  expect(checkoutShouldHide(entry, 100)).toBe(false)
  focus(false)
  expect(checkoutShouldHide(entry, 700)).toBe(false)
  focus(true)
  expect(checkoutShouldHide(entry, 850)).toBe(false)
  focus(false)
  expect(checkoutShouldHide(entry, 950)).toBe(false)
  expect(checkoutShouldHide(entry, 1250)).toBe(true)
  entry.lastStateChangeAt = 1300
  expect(checkoutShouldHide(entry, 1500)).toBe(false)
})

test('Нативно скрытое окно не поглощает следующее нажатие', () => {
  const { entry } = popup()
  expect(checkoutVisible(entry, 650)).toBe(false)
  expect(checkoutShouldHide(entry, 650)).toBe(false)
  expect(checkoutShouldHide(entry, 950)).toBe(true)
})

// Shape of upstream minified relay, with deliberately different identifier names.
const fixture = `
function poll(entry,msg){if(!entry.win.document.hasFocus())hide(entry,msg.popupId,!0)}
function toggle(entry,msg){if(performance.now()-entry.lastStateChangeAt<debounce())return;if(entry.visible)hide(entry,msg.popupId,!0);else show(entry,msg.popupId,msg.x,msg.y)}
function show(entry,id,x,y){if(entry.visible)return;let api=entry.win.SteamClient?.Window;entry.visible=!0;events.push("show:"+id)}
function hide(entry,id){entry.visible=false;events.push("hide:"+id)}
function debounce(){return 250}
return {poll,toggle,show}
`

test('Изменение только checkout; неизвестный или неоднозначный бандл остаётся оригинальным', () => {
  const result = patchCheckoutPopup(fixture)
  expect(result.applied).toBe(true)
  const events: string[] = []
  const relay = new Function('events', 'performance', result.source)(events, { now: () => 1000 })
  const { entry } = popup()
  relay.toggle(entry, { popupId: 'booster-checkout__sb_topup', x: 0, y: 0 })
  expect(events).toEqual(['show:booster-checkout__sb_topup'])
  relay.toggle({ ...entry, lastStateChangeAt: 900 }, { popupId: 'another-popup', x: 0, y: 0 })
  expect(events).toHaveLength(1)
  expect(patchCheckoutPopup(fixture.replace('debounce()', 'different(1)'))).toEqual({
    source: fixture.replace('debounce()', 'different(1)'),
    applied: false,
  })
  expect(patchCheckoutPopup(fixture + fixture)).toEqual({ source: fixture + fixture, applied: false })
})
