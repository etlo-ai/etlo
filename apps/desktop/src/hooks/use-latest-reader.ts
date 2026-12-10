import { useLayoutEffect, useRef, useState } from 'react'

export function useLatestReader<T>(value: T): () => T {
  const ref = useRef(value)
  useLayoutEffect(() => {
    ref.current = value
  })
  const [read] = useState(() => () => ref.current)
  return read
}
