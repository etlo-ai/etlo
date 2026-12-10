import { communitySlugOf } from '@etlo/connector-sdk/community-id'
import type { CommunityConnectorDetail, CommunityEntry } from '~/lib/engine'

export interface FeaturedPreviewData {
  title: string
  metricLabel: string
  metricValue: string
  accent: string
  accentIndex: number
  bars: readonly number[]
  rows: readonly { label: string; value: string }[]
}

const CURATED_PREVIEWS: Record<string, FeaturedPreviewData> = {
  scryfall: {
    title: 'Commander',
    metricLabel: 'Avg mana',
    metricValue: '2.84',
    accent: 'var(--chart-1)',
    accentIndex: 2,
    bars: [22, 54, 88, 72, 44, 24],
    rows: [
      { label: 'Rhystic Study', value: '$46.20' },
      { label: 'Smothering Tithe', value: '$31.40' },
    ],
  },
  lichess: {
    title: 'Openings',
    metricLabel: 'Rapid Elo',
    metricValue: '1,612',
    accent: 'var(--chart-2)',
    accentIndex: 5,
    bars: [38, 45, 42, 58, 66, 86],
    rows: [
      { label: 'Sicilian', value: '58%' },
      { label: 'Queen’s Gambit', value: '54%' },
    ],
  },
  formula1: {
    title: '2024 Season',
    metricLabel: 'Champion pts',
    metricValue: '437',
    accent: 'var(--chart-3)',
    accentIndex: 0,
    bars: [92, 78, 72, 62, 54, 42],
    rows: [
      { label: 'Max Verstappen', value: '9 wins' },
      { label: 'Lando Norris', value: '374 pts' },
    ],
  },
  github: {
    title: 'Engineering',
    metricLabel: 'Median merge',
    metricValue: '4.2 h',
    accent: 'var(--chart-4)',
    accentIndex: 4,
    bars: [36, 48, 62, 54, 84, 70],
    rows: [
      { label: 'Merged PRs', value: '128' },
      { label: 'Open issues', value: '34' },
    ],
  },
  stripe: {
    title: 'Revenue',
    metricLabel: 'MRR',
    metricValue: '$48.2k',
    accent: 'var(--chart-5)',
    accentIndex: 5,
    bars: [34, 42, 51, 63, 74, 90],
    rows: [
      { label: 'Net volume', value: '$51.4k' },
      { label: 'Active subs', value: '412' },
    ],
  },
  hubspot: {
    title: 'Pipeline',
    metricLabel: 'Open deals',
    metricValue: '$184k',
    accent: 'var(--chart-3)',
    accentIndex: 2,
    bars: [88, 70, 56, 42, 30, 22],
    rows: [
      { label: 'Won this month', value: '14' },
      { label: 'Avg cycle', value: '18 d' },
    ],
  },
  notion: {
    title: 'Workspace',
    metricLabel: 'Pages',
    metricValue: '312',
    accent: 'var(--chart-4)',
    accentIndex: 3,
    bars: [28, 44, 58, 82, 64, 48],
    rows: [
      { label: 'Databases', value: '18' },
      { label: 'Edited today', value: '27' },
    ],
  },
}

function fallbackBars(streams: readonly CommunityConnectorDetail['streams'][number][]): number[] {
  const counts = streams.slice(0, 6).map((stream) => stream.columnList.length || stream.columns)
  if (counts.length === 0) return [32, 56, 84, 64, 48, 30]
  const max = Math.max(...counts, 1)
  return counts.map((count) => Math.max(22, Math.round((count / max) * 90)))
}

export function previewForConnector(
  connector: CommunityEntry,
  detail: CommunityConnectorDetail | undefined,
): FeaturedPreviewData {
  const curated = CURATED_PREVIEWS[communitySlugOf(connector.id)]
  if (curated) return curated
  const streams = detail?.streams ?? []
  return {
    title: connector.name,
    metricLabel: 'Tables',
    metricValue: detail ? String(streams.length) : `v${connector.version}`,
    accent: 'var(--primary)',
    accentIndex: 0,
    bars: fallbackBars(streams),
    rows: streams.slice(0, 2).map((stream) => ({
      label: stream.name,
      value: `${stream.columnList.length || stream.columns} cols`,
    })),
  }
}
