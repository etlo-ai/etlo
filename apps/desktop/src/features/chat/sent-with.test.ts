import { expect, test } from 'bun:test'
import { sentWith } from '~/features/chat/sent-with'
import type { SentFromExplore } from '~/features/explore/explore-chat'

const EXPLORING: SentFromExplore = {
  widgetId: 'won_by_month',
  filters: {},
  breakdown: 'owner',
  narrowings: [],
  chartType: 'bar',
  point: { x: '2026-03-01', series: 'Ada' },
}

const EDITING = { selected: 'won_by_month', filterValues: { period: 'last_12_months' } }

const NOWHERE = { editor: undefined, explore: null }

test('a message sent from the explore view carries the view, with the point that is open', () => {
  expect(sentWith({ editor: undefined, explore: EXPLORING }, undefined)).toEqual({ explore: EXPLORING })
})

test('a message sent from anywhere else carries no explore view', () => {
  expect(sentWith(NOWHERE, undefined)).toEqual({})
  expect(sentWith({ editor: EDITING, explore: null }, undefined)).toEqual({ editor: EDITING })
})

test('a question about a point carries that point in place of the open one', () => {
  const point = { x: '2026-04-01', series: 'Grace', value: 41200 }

  expect(sentWith({ editor: undefined, explore: EXPLORING }, { kind: 'point', point })).toEqual({
    explore: { ...EXPLORING, point },
  })
})

test('a question about a point asked after the explore view closed is sent as a plain message', () => {
  expect(sentWith(NOWHERE, { kind: 'point', point: { x: '2026-04-01' } })).toEqual({})
})

test('a request made for the dashboard editor carries its selection, before the panel has seen the editor open', () => {
  expect(sentWith({ editor: undefined, explore: EXPLORING }, { kind: 'editor', request: EDITING })).toEqual({
    editor: EDITING,
  })
})

test('the dashboard editor has no explore view, so a message from it never carries one', () => {
  expect(sentWith({ editor: EDITING, explore: EXPLORING }, undefined)).toEqual({ editor: EDITING })
})
