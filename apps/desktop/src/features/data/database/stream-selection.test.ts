import { expect, test } from 'bun:test'
import {
  isStreamOn,
  offStreams,
  streamChoice,
  streamSettingsFromPicks,
  streamsLabel,
  streamsReadyForDiscovery,
  toggledStream,
} from './stream-selection'

const streams = [{ name: 'deal' }, { name: 'company' }, { name: 'note' }]

test('a connector that lists no streams, as a built-in, offers no choice of them and syncs all of its own', () => {
  expect(streamChoice(undefined)).toBeNull()
  expect(streamChoice([])).toBeNull()
  expect(streamChoice(streams)).toBe(streams)
})

test('a stream is off only when its settings say so; a mode alone leaves it on', () => {
  expect(offStreams({ deal: { mode: 'append_history' }, note: { enabled: false } })).toEqual(['note'])
  expect(offStreams(undefined)).toEqual([])
})

test('the source card counts streams only when some are off and the connector lists them', () => {
  expect(streamsLabel(streams, { note: { enabled: false } })).toBe('2 of 3 streams')
  expect(streamsLabel(streams, { deal: { mode: 'merge' } })).toBeNull()
  expect(streamsLabel(null, { note: { enabled: false } })).toBeNull()
  expect(streamsLabel([], undefined)).toBeNull()
  expect(streamsLabel(streams, { note: { enabled: false } }, true)).toBeNull()
})

test('toggledStream tracks overrides relative to defaultSelected or saved state and omits reverted picks', () => {
  const optInOn = toggledStream({}, 'order', true, false)
  expect(optInOn).toEqual({ order: true })
  expect(isStreamOn('order', false, optInOn)).toBe(true)
  expect(isStreamOn('draft', false, optInOn)).toBe(false)
  expect(toggledStream(optInOn, 'order', false, false)).toEqual({})

  const optOutOff = toggledStream({}, 'campaign', false, true)
  expect(optOutOff).toEqual({ campaign: false })
  expect(isStreamOn('campaign', true, optOutOff)).toBe(false)
  expect(toggledStream(optOutOff, 'campaign', true, true)).toEqual({})
})

test('streamSettingsFromPicks converts overrides to StreamChanges and filters removed streams when visible names are known', () => {
  expect(streamSettingsFromPicks({})).toBeUndefined()
  expect(streamSettingsFromPicks({ order: true, campaign: false })).toEqual({
    order: { enabled: true },
    campaign: { enabled: false },
  })
  expect(streamSettingsFromPicks({ order: true, removed_report: false }, new Set(['order']))).toEqual({
    order: { enabled: true },
  })
  expect(streamSettingsFromPicks({ removed_report: false }, new Set(['campaign']))).toBeUndefined()
})

test('streamsReadyForDiscovery requires credentials and required non-list settings while allowing optional structured_list to be empty', () => {
  const fields = [
    { key: 'token', label: 'Token', type: 'secret' as const, required: true },
    {
      key: 'custom_reports',
      label: 'Custom reports',
      type: 'structured_list' as const,
      itemLabel: 'Custom report',
      fields: [{ key: 'name', label: 'Name', type: 'string' as const, required: true }],
    },
  ]
  expect(streamsReadyForDiscovery(fields, { token: '', custom_reports: [] })).toBe(false)
  expect(streamsReadyForDiscovery(fields, { token: 'tok', custom_reports: [] })).toBe(true)

  const withRequiredList = [fields[0]!, { ...fields[1]!, required: true }]
  expect(streamsReadyForDiscovery(withRequiredList, { token: 'tok', custom_reports: [] })).toBe(false)
  expect(
    streamsReadyForDiscovery(withRequiredList, { token: 'tok', custom_reports: [{ name: 'daily' }] }),
  ).toBe(true)
})
