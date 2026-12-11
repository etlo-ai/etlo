import { expect, test } from 'bun:test'
import { sentWith } from '~/features/chat/sent-with'
import type { SentFromExplore } from '~/features/explore/explore-chat'
import type { ExploreChatSnapshot } from '~/features/explore/explore-chat-store'

const EXPLORING_VIEW: SentFromExplore = {
  widgetId: 'won_by_month',
  filters: {},
  breakdown: 'owner',
  narrowings: [],
  chartType: 'bar',
  point: { x: '2026-03-01', series: 'Ada' },
}

const EXPLORING: ExploreChatSnapshot = {
  dashboardId: 'pipeline',
  view: EXPLORING_VIEW,
}

const EDITING = { selected: 'won_by_month', filterValues: { period: 'last_12_months' } }

const NOWHERE = { dashboardId: undefined, editor: undefined, explore: null }

test('a message sent from the explore view carries the view, with the point that is open', () => {
  expect(sentWith({ dashboardId: 'pipeline', editor: undefined, explore: EXPLORING }, undefined)).toEqual({
    explore: EXPLORING_VIEW,
  })
})

test('a message sent from anywhere else carries no explore view', () => {
  expect(sentWith(NOWHERE, undefined)).toEqual({})
  expect(sentWith({ dashboardId: 'pipeline', editor: EDITING, explore: null }, undefined)).toEqual({
    editor: EDITING,
  })
})

test('a message without a matching dashboardId never sends a stale explore view', () => {
  expect(sentWith({ dashboardId: undefined, editor: undefined, explore: EXPLORING }, undefined)).toEqual({})
  expect(sentWith({ dashboardId: 'sales', editor: undefined, explore: EXPLORING }, undefined)).toEqual({})
})

test('a question about a point carries that point in place of the open one', () => {
  const point = { x: '2026-04-01', series: 'Grace', value: 41200 }

  expect(
    sentWith({ dashboardId: 'pipeline', editor: undefined, explore: EXPLORING }, { kind: 'point', point }),
  ).toEqual({
    explore: { ...EXPLORING_VIEW, point },
  })
})

test('a question about a point asked after the explore view closed is sent as a plain message', () => {
  expect(sentWith(NOWHERE, { kind: 'point', point: { x: '2026-04-01' } })).toEqual({})
})

test('a request made for the dashboard editor carries its selection, before the panel has seen the editor open', () => {
  expect(
    sentWith(
      { dashboardId: 'pipeline', editor: undefined, explore: EXPLORING },
      { kind: 'editor', request: EDITING },
    ),
  ).toEqual({
    editor: EDITING,
  })
})

test('the dashboard editor has no explore view, so a message from it never carries one', () => {
  expect(sentWith({ dashboardId: 'pipeline', editor: EDITING, explore: EXPLORING }, undefined)).toEqual({
    editor: EDITING,
  })
})
