import { describe, expect, test } from 'bun:test'
import {
  activeLiveValue,
  initialLiveValuePicker,
  insertionRange,
  liveValuePickerReducer,
  opensPicker,
  pickerSpot,
  startLiveValuePicker,
  type LiveValuePickerEffect,
  type LiveValuePickerEvent,
  type LiveValuePickerState,
} from '~/features/dashboard/text/live-value-picker-reducer'

const at = { top: 24, left: 80 }
const sources = ['{{revenue.value}}', '{{revenue.change}}', '{{revenue.comparison}}']

function run(events: LiveValuePickerEvent[], from: LiveValuePickerState = initialLiveValuePicker) {
  const effects: LiveValuePickerEffect[] = []
  const state = events.reduce(
    (current, event) => liveValuePickerReducer(current, event, (effect) => void effects.push(effect)),
    from,
  )
  return { state, effects }
}

const after = (events: LiveValuePickerEvent[], from?: LiveValuePickerState) => run(events, from).state

describe('the live value picker', () => {
  test('starts closed and watches the editor for picker transactions', () => {
    const effects: LiveValuePickerEffect[] = []
    expect(startLiveValuePicker((effect) => void effects.push(effect))).toEqual(initialLiveValuePicker)
    expect(effects).toEqual([{ type: 'watch-editor' }])
  })

  test('opens where the text asked for it, with nothing typed and the first choice active', () => {
    const state = after([{ type: 'opened', by: 'braces', at }])
    expect(state).toMatchObject({ open: true, by: 'braces', at, query: '' })
    expect(activeLiveValue(state, sources)).toBe('{{revenue.value}}')
  })

  test('arrows move the active choice and wrap around the ends', () => {
    const down = after([
      { type: 'opened', by: 'toolbar', at },
      { type: 'moved', by: 1, among: sources },
    ])
    expect(activeLiveValue(down, sources)).toBe('{{revenue.change}}')
    const up = after([
      { type: 'opened', by: 'toolbar', at },
      { type: 'moved', by: -1, among: sources },
    ])
    expect(activeLiveValue(up, sources)).toBe('{{revenue.comparison}}')
  })

  test('typing narrows and the first match becomes active again', () => {
    const state = after([
      { type: 'opened', by: 'toolbar', at },
      { type: 'moved', by: 1, among: sources },
      { type: 'query-typed', query: 'comp' },
    ])
    expect(activeLiveValue(state, ['{{revenue.comparison}}'])).toBe('{{revenue.comparison}}')
  })

  test('an active choice that drops out of the list hands over to the first one left', () => {
    const state = after([
      { type: 'opened', by: 'toolbar', at },
      { type: 'moved', by: 1, among: sources },
    ])
    expect(activeLiveValue(state, ['{{revenue.value}}'])).toBe('{{revenue.value}}')
    expect(activeLiveValue(state, [])).toBeNull()
  })

  test('a pick inserts the value where the picker was opened from, and closes', () => {
    const opened: LiveValuePickerEvent = { type: 'opened', by: 'braces', at }
    expect(run([opened, { type: 'picked', source: '{{revenue.change}}' }])).toEqual({
      state: initialLiveValuePicker,
      effects: [{ type: 'insert', by: 'braces', source: '{{revenue.change}}' }],
    })
    expect(
      run([opened, { type: 'moved', by: 1, among: sources }, { type: 'entered', among: sources }]),
    ).toEqual({
      state: initialLiveValuePicker,
      effects: [{ type: 'insert', by: 'braces', source: '{{revenue.change}}' }],
    })
    expect(run([opened, { type: 'entered', among: [] }]).effects).toEqual([])
  })

  test('Escape closes it and hands the cursor back to the text', () => {
    expect(run([{ type: 'opened', by: 'toolbar', at }, { type: 'escaped' }])).toEqual({
      state: initialLiveValuePicker,
      effects: [{ type: 'focus-text' }],
    })
  })

  test('stays open while focus moves to the text or the toolbar, and leaves the text when it moves elsewhere', () => {
    const opened: LiveValuePickerEvent = { type: 'opened', by: 'toolbar', at }
    expect(run([opened, { type: 'blurred', to: 'text' }, { type: 'blurred', to: 'toolbar' }])).toEqual({
      state: after([opened]),
      effects: [],
    })
    expect(run([opened, { type: 'blurred', to: 'elsewhere' }])).toEqual({
      state: initialLiveValuePicker,
      effects: [{ type: 'leave' }],
    })
    expect(activeLiveValue(initialLiveValuePicker, sources)).toBeNull()
  })

  test('a closed picker ignores what is typed, the arrows, a pick and a blur', () => {
    expect(
      run([
        { type: 'query-typed', query: 'x' },
        { type: 'moved', by: 1, among: sources },
        { type: 'picked', source: '{{revenue.value}}' },
        { type: 'blurred', to: 'elsewhere' },
      ]),
    ).toEqual({ state: initialLiveValuePicker, effects: [] })
  })
})

describe('what typing opens the picker', () => {
  test('a second brace typed after a first one', () => {
    expect(opensPicker('Revenue is {', '{')).toBe(true)
    expect(opensPicker('Revenue is ', '{')).toBe(false)
    expect(opensPicker('Revenue is {', 'x')).toBe(false)
  })

  test('not a third brace in a row', () => {
    expect(opensPicker('Revenue is {{', '{')).toBe(false)
  })
})

describe('where a picked value goes', () => {
  const selection = { from: 14, to: 14 }

  test('opened by typing {{, it takes the place of the two braces', () => {
    expect(insertionRange('braces', selection, '{{')).toEqual({ from: 12, to: 14 })
  })

  test('opened from the toolbar, it takes the place of the selection as typing would', () => {
    expect(insertionRange('toolbar', { from: 3, to: 9 }, 'ab')).toEqual({ from: 3, to: 9 })
  })

  test('the braces gone by the time of the pick, it goes at the cursor', () => {
    expect(insertionRange('braces', selection, ' {')).toEqual(selection)
  })
})

describe('where the picker opens', () => {
  const box = { left: 100, top: 200, width: 600 }

  test('under the cursor, measured from the text block', () => {
    expect(pickerSpot({ left: 250, bottom: 230 }, box, 320)).toEqual({ top: 34, left: 150 })
  })

  test('moved left so it stays within the text block, and never past its left edge', () => {
    expect(pickerSpot({ left: 650, bottom: 230 }, box, 320)).toEqual({ top: 34, left: 280 })
    expect(pickerSpot({ left: 650, bottom: 230 }, { ...box, width: 200 }, 320)).toEqual({ top: 34, left: 0 })
  })
})
