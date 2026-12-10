import { useEffect, useState } from 'react'

export function useDebouncedValue<T>(value: T, ms: number) {
  const [settled, setSettled] = useState(value)
  const json = JSON.stringify(value)
  // oxlint-disable-next-line etlo/no-setter-in-effect -- a timer on a value, allowed by docs/frontend-state.md: the hook's whole job, nothing decided
  useEffect(() => {
    const timer = setTimeout(() => setSettled(JSON.parse(json) as T), ms)
    return () => clearTimeout(timer)
  }, [json, ms])
  return { settled, settling: json !== JSON.stringify(settled) }
}
