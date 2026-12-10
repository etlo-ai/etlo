import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export const HeaderActionsSlot = createContext<HTMLElement | null>(null)

export function HeaderActions({ children }: { children: ReactNode }) {
  const slot = useContext(HeaderActionsSlot)
  if (!slot) return null
  return createPortal(children, slot)
}
