import { useEffect, useState } from 'react'

export function useDelayedFlag(active: boolean, delayMs: number): boolean {
  const [shown, setShown] = useState(false)

  // oxlint-disable-next-line etlo/no-setter-in-effect -- timer delay on a boolean flag, matching useDebouncedValue
  useEffect(() => {
    if (!active || delayMs <= 0) return
    const timer = setTimeout(() => setShown(true), delayMs)
    return () => {
      clearTimeout(timer)
      setShown(false)
    }
  }, [active, delayMs])

  if (!active) return false
  return delayMs <= 0 || shown
}
