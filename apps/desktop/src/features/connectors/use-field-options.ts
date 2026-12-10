import { useQueries, useQuery } from '@tanstack/react-query'
import { useDebouncedValue } from '~/hooks/use-debounced-value'
import {
  client,
  EngineError,
  type FormConnector,
  type DraftInput,
  type FieldOptionsInput,
  type SourceAccount,
} from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import {
  accountField,
  accountLocked,
  collapsedOption,
  credentialField,
  lockedPickers,
  optionPickers,
  problemOf,
  type OptionPickerSpec,
  type OptionsLoad,
  type Problem,
} from './field-options'
import { typedHostsOf } from './typed-hosts'

const SETTLE_MS = 400

export interface PickerOptions {
  locked: boolean
  loading: boolean
  load: OptionsLoad | undefined
  error: Problem | undefined
}

const NOT_ASKED: PickerOptions = { locked: true, loading: false, load: undefined, error: undefined }

export interface SavedDraft {
  source?: string
  saved: (key: string) => boolean
  open: ReadonlySet<string>
}

async function loadOptions(input: FieldOptionsInput): Promise<OptionsLoad> {
  try {
    return await client.sources.options(input)
  } catch (error) {
    if (!(error instanceof EngineError && error.status === 409)) throw error
    const reach = await client.sources.hosts({ connector: input.connector, config: input.config })
    return { status: 'unconfirmed', hosts: typedHostsOf(reach) }
  }
}

async function readAccount(input: DraftInput) {
  try {
    return await client.sources.account(input)
  } catch (error) {
    if (error instanceof EngineError && error.status === 409) return null
    throw error
  }
}

export interface DraftAccount {
  field: string | undefined
  account: SourceAccount | undefined
  problem: Problem | undefined
  refused: boolean
  checking: boolean
}

function pickerError(load: OptionsLoad | undefined, secret: string | undefined, error: Error | null) {
  if (load?.status === 'failed') return problemOf(load)
  if (load?.status === 'refused' && secret === undefined) return problemOf(load)
  return error ? { message: error.message } : undefined
}

const holdsValue = (value: unknown) =>
  Array.isArray(value) ? value.length > 0 : typeof value === 'string' && value.trim() !== ''

function filledIn(settled: Record<string, unknown>, saved: SavedDraft | undefined, key: string) {
  if (settled[key] === undefined) return saved?.saved(key) ?? false
  return holdsValue(settled[key])
}

const DRAFT_READ = {
  gcTime: 0,
  staleTime: Infinity,
  retry: false,
  refetchOnWindowFocus: false,
} as const

type AccountRead = Awaited<ReturnType<typeof readAccount>> | undefined

function accountQueryState(
  connector: FormConnector | null,
  fields: FormConnector['configFields'],
  settled: Record<string, unknown>,
  saved: SavedDraft | undefined,
) {
  const locked = accountLocked(fields, (key) => filledIn(settled, saved, key))
  const replaced = fields.some((field) => field.type === 'secret' && holdsValue(settled[field.key]))
  const wanted = connector?.hasAccount === true && (!saved || replaced)
  return { wanted, enabled: wanted && !locked }
}

function summarizeAccountRead(read: AccountRead, error: Error | null) {
  if (read?.status === 'loaded') {
    return { account: read.account, problem: undefined, refused: false }
  }
  if (read?.status === 'refused' || read?.status === 'failed') {
    return { account: undefined, problem: problemOf(read), refused: read.status === 'refused' }
  }
  return { account: undefined, problem: error ? { message: error.message } : undefined, refused: false }
}

function useDraftAccount(
  connector: FormConnector | null,
  input: DraftInput,
  saved: SavedDraft | undefined,
  settling: boolean,
): DraftAccount {
  const fields = connector?.configFields ?? []
  const { wanted, enabled } = accountQueryState(connector, fields, input.config, saved)
  const result = useQuery({
    queryKey: queryKeys.draftAccount(input),
    queryFn: () => readAccount(input),
    enabled,
    ...DRAFT_READ,
  })
  const summary = summarizeAccountRead(result.data, result.error)
  return {
    field: accountField(connector?.setup, fields),
    ...summary,
    checking: (wanted && settling) || (enabled && result.isPending),
  }
}

function isPickerShown(
  picker: OptionPickerSpec,
  saved: SavedDraft | undefined,
  activeStructuredLists: ReadonlySet<string> | undefined,
) {
  if (picker.owner.type !== 'structured_list') return !saved || saved.open.has(picker.key)
  const opened = !saved || saved.open.has(picker.owner.key)
  const active = activeStructuredLists === undefined || activeStructuredLists.has(picker.owner.key)
  return opened && active
}

function pickerCredentialField(connector: FormConnector | null, key: string) {
  return connector ? credentialField(connector.setup, connector.configFields, key) : undefined
}

function refusedCredentialProblem(
  load: OptionsLoad | undefined,
  connector: FormConnector | null,
  pickerKey: string,
): { key: string; problem: Problem } | undefined {
  if (load?.status !== 'refused') return undefined
  const key = pickerCredentialField(connector, pickerKey)
  return key ? { key, problem: problemOf(load) } : undefined
}

interface PickerQueryResult {
  data: OptionsLoad | undefined
  error: Error | null
  isPending: boolean
}

function resolvePickerResult(
  picker: OptionPickerSpec,
  result: PickerQueryResult,
  context: {
    connector: FormConnector | null
    isLocked: boolean
    shown: boolean
    settling: boolean
  },
) {
  const { connector, isLocked, shown, settling } = context
  const load = result.data
  const credentialProblem = refusedCredentialProblem(load, connector, picker.key)
  const pending = shown && (settling || (!isLocked && result.isPending))
  const checkingKey =
    pending && connector && !connector.hasAccount ? pickerCredentialField(connector, picker.key) : undefined
  return {
    state: {
      locked: isLocked || credentialProblem !== undefined,
      loading: pending,
      load,
      error: pickerError(load, credentialProblem?.key, result.error),
    },
    credentialProblem,
    checkingKey,
  }
}

function unusableKeys(
  byPicker: ReadonlyMap<string, PickerOptions>,
  credentialProblems: ReadonlyMap<string, Problem>,
  checking: ReadonlySet<string>,
  account: DraftAccount,
) {
  const unusable = new Set([...credentialProblems.keys(), ...checking])
  if (account.refused && account.field) unusable.add(account.field)
  for (const [key, picker] of byPicker) {
    if (picker.locked || picker.loading) unusable.add(key)
  }
  return unusable
}

function summarizePickers(
  pickers: OptionPickerSpec[],
  results: readonly PickerQueryResult[],
  account: DraftAccount,
  context: {
    connector: FormConnector | null
    locked: ReadonlySet<string>
    saved: SavedDraft | undefined
    activeStructuredLists: ReadonlySet<string> | undefined
    settling: boolean
  },
) {
  const byPicker = new Map<string, PickerOptions>()
  const credentialProblems = new Map<string, Problem>()
  const checking = new Set<string>()
  if (account.checking && account.field) checking.add(account.field)

  pickers.forEach((picker, index) => {
    const result = results[index]
    if (!result) return
    const shown =
      context.connector !== null && isPickerShown(picker, context.saved, context.activeStructuredLists)
    const resolved = resolvePickerResult(picker, result, {
      connector: context.connector,
      isLocked: context.locked.has(picker.key),
      shown,
      settling: context.settling,
    })
    byPicker.set(picker.key, resolved.state)
    if (resolved.credentialProblem) {
      credentialProblems.set(resolved.credentialProblem.key, resolved.credentialProblem.problem)
    }
    if (resolved.checkingKey) checking.add(resolved.checkingKey)
  })

  return {
    byPicker,
    credentialProblems,
    checking,
    unusable: unusableKeys(byPicker, credentialProblems, checking, account),
  }
}

export function useFieldOptions(
  connector: FormConnector | null,
  draft: Record<string, unknown>,
  confirmedHosts: string[],
  saved?: SavedDraft,
  activeStructuredLists?: ReadonlySet<string>,
) {
  const fields = connector?.configFields ?? []
  const { settled, settling } = useDebouncedValue(draft, SETTLE_MS)
  const input: DraftInput = {
    connector: connector?.id ?? '',
    config: settled,
    confirmedHosts,
    source: saved?.source,
  }
  const account = useDraftAccount(connector, input, saved, settling)
  const locked = lockedPickers(connector?.setup, fields, (key) => filledIn(settled, saved, key))
  const pickers = optionPickers(fields)
  const results = useQueries({
    queries: pickers.map((picker) => {
      const load = { ...input, field: picker.key }
      const shown = isPickerShown(picker, saved, activeStructuredLists)
      return {
        queryKey: queryKeys.fieldOptions(load),
        queryFn: () => loadOptions(load),
        enabled: connector !== null && shown && !locked.has(picker.key),
        ...DRAFT_READ,
      }
    }),
  })

  const { byPicker, credentialProblems, checking, unusable } = summarizePickers(pickers, results, account, {
    connector,
    locked,
    saved,
    activeStructuredLists,
    settling,
  })

  return {
    picker: (key: string) => byPicker.get(key) ?? NOT_ASKED,
    problemAt: (key: string) =>
      credentialProblems.get(key) ?? (account.field === key ? account.problem : undefined),
    checking,
    unusable,
    collapsed: (key: string) => {
      const found = pickers.find((picker) => picker.key === key)
      return found ? collapsedOption(found.field, byPicker.get(key)?.load) : null
    },
    account,
  }
}

export type FieldOptions = ReturnType<typeof useFieldOptions>
