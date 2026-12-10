import { skipToken, useQuery } from '@tanstack/react-query'
import { client, type KeptValueChanges, type Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import type { CauseNames } from './value-changes-text'

export function useKeptValueChanges(turnId: string | undefined): KeptValueChanges | undefined {
  const { data } = useQuery({
    queryKey: queryKeys.valueChanges.turn(turnId ?? ''),
    queryFn: turnId !== undefined ? () => client.turns.valueChanges(turnId) : skipToken,
  })
  return data?.kind === 'kept' ? data.changes : undefined
}

function causeNamesOf(overview: Overview | undefined): CauseNames {
  return {
    sources: new Map(overview?.sources.map((source) => [source.id, source.name])),
    dashboards: new Map(overview?.dashboards.map((dashboard) => [dashboard.id, dashboard.title])),
  }
}

export function useCauseNames(): CauseNames {
  const { data } = useQuery({ queryKey: queryKeys.overview, queryFn: () => client.overview() })
  return causeNamesOf(data)
}
