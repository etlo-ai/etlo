import type * as React from 'react'
import {
  Collapsible as CollapsiblePrimitive,
  CollapsiblePanel as CollapsiblePanelPrimitive,
  CollapsibleTrigger as CollapsibleTriggerPrimitive,
} from '@ui-sdk/react/collapsible'

function Collapsible({
  ...props
}: Omit<React.ComponentProps<typeof CollapsiblePrimitive>, 'children'> & { children?: React.ReactNode }) {
  return <CollapsiblePrimitive {...props} />
}

function CollapsibleTrigger({
  ...props
}: Omit<React.ComponentProps<typeof CollapsibleTriggerPrimitive>, 'children'> & {
  children?: React.ReactNode
}) {
  return <CollapsibleTriggerPrimitive {...props} />
}

function CollapsibleContent({
  ...props
}: Omit<React.ComponentProps<typeof CollapsiblePanelPrimitive>, 'children'> & {
  children?: React.ReactNode
}) {
  return <CollapsiblePanelPrimitive {...props} />
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent }
