import { MONDAY, weekdayOfWeekStart, type WeekStart, type Weekday } from '@etlo/calendar'
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query'
import { useContext } from 'react'
import { client } from '~/lib/engine'
import { formattingStore } from '~/lib/formatting'
import { queryKeys } from '~/lib/query-keys'

const DEFAULT_CURRENCY = 'USD'
const fallbackQueryClient = new QueryClient({
  defaultOptions: { queries: { enabled: false, retry: false } },
})

export const CURRENCY_OPTIONS: readonly { value: string; label: string }[] = [
  { value: 'USD', label: 'USD · US Dollar ($)' },
  { value: 'EUR', label: 'EUR · Euro (€)' },
  { value: 'GBP', label: 'GBP · British Pound (£)' },
  { value: 'DKK', label: 'DKK · Danish Krone' },
  { value: 'SEK', label: 'SEK · Swedish Krona' },
  { value: 'NOK', label: 'NOK · Norwegian Krone' },
  { value: 'CHF', label: 'CHF · Swiss Franc' },
  { value: 'CAD', label: 'CAD · Canadian Dollar' },
  { value: 'AUD', label: 'AUD · Australian Dollar' },
  { value: 'JPY', label: 'JPY · Japanese Yen (¥)' },
  { value: 'INR', label: 'INR · Indian Rupee (₹)' },
  { value: 'BRL', label: 'BRL · Brazilian Real' },
  { value: 'SGD', label: 'SGD · Singapore Dollar' },
  { value: 'PLN', label: 'PLN · Polish Zloty' },
  { value: 'NZD', label: 'NZD · New Zealand Dollar' },
]

export const WEEK_START_OPTIONS: readonly { value: WeekStart; label: string }[] = [
  { value: 'monday', label: 'Monday' },
  { value: 'sunday', label: 'Sunday' },
]

export function useProjectSettings() {
  const queryClient = useContext(QueryClientContext)
  return useQuery(
    {
      queryKey: queryKeys.project,
      enabled: queryClient !== undefined,
      queryFn: async () => {
        const settings = await client.project.get()
        formattingStore.setDefaultCurrency(settings.currency)
        return settings
      },
    },
    queryClient ?? fallbackQueryClient,
  )
}

export function useProjectCurrency(): string {
  const { data } = useProjectSettings()
  return data?.currency ?? DEFAULT_CURRENCY
}

export function useProjectWeekStart(): Weekday {
  const { data } = useProjectSettings()
  return data ? weekdayOfWeekStart(data.weekStart) : MONDAY
}
