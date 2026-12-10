import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query'
import type { SqlLintWarning } from '@etlo/engine'
import {
  deriveProfileDiagnostics,
  isProfileLoading,
  type QueryProfileState,
} from '~/features/data/sql/sql-diagnostics-model'
import { useDebouncedValue } from '~/hooks/use-debounced-value'
import { client } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

const LINT_DEBOUNCE_MS = 400

interface SqlDiagnosticsState {
  warnings: readonly SqlLintWarning[]
  lintLoading: boolean
  profileState: QueryProfileState
  profileLoading: boolean
  canProfile: boolean
  runProfile: () => void
  clearProfile: () => void
}

export function useSqlDiagnostics(sql: string, lintEnabled: boolean): SqlDiagnosticsState {
  const trimmed = lintEnabled ? sql.trim() : ''
  const { settled } = useDebouncedValue(trimmed, LINT_DEBOUNCE_MS)
  const canLint = lintEnabled && settled !== ''

  const lint = useQuery({
    queryKey: queryKeys.queryLint(settled),
    queryFn: () => client.lintQuery(settled),
    enabled: canLint,
    placeholderData: canLint ? keepPreviousData : undefined,
    retry: false,
  })

  const profileMutation = useMutation({
    mutationFn: (targetSql: string) => client.profileQuery(targetSql),
  })

  const canProfile = trimmed !== ''
  const profileState = deriveProfileDiagnostics({
    sql: trimmed,
    profiledSql: profileMutation.variables,
    profile: profileMutation.data?.profile,
    isPending: profileMutation.isPending,
    error: profileMutation.error,
  })
  const profileLoading = isProfileLoading(profileState)

  return {
    warnings: lintEnabled && canProfile ? (lint.data?.warnings ?? []) : [],
    lintLoading: canLint && lint.isFetching,
    profileState,
    profileLoading,
    canProfile,
    runProfile: () => {
      if (canProfile) profileMutation.mutate(trimmed)
    },
    clearProfile: () => {
      profileMutation.reset()
    },
  }
}
