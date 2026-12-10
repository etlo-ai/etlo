import type { ReactNode } from 'react'
import { ChevronRightIcon } from 'lucide-react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { SidebarGroup, SidebarGroupContent, SidebarGroupLabel } from '~/components/ui/sidebar'

export function SidebarSection({
  label,
  open,
  onOpenChange,
  headerWrap,
  children,
}: {
  label: string
  open?: boolean
  onOpenChange?: (open: boolean) => void
  headerWrap?: (header: ReactNode) => ReactNode
  children: ReactNode
}) {
  const header = (
    <SidebarGroupLabel
      render={<CollapsibleTrigger />}
      className="hover:bg-sidebar-hover hover:text-sidebar-accent-foreground w-full gap-2 text-left [&[data-open]>svg]:rotate-90"
    >
      <ChevronRightIcon />
      {label}
    </SidebarGroupLabel>
  )
  return (
    <Collapsible
      defaultOpen={open === undefined ? true : undefined}
      open={open}
      onOpenChange={onOpenChange}
      data-slot="sidebar-group"
      render={<SidebarGroup className="gap-px py-0 data-open:pb-3" />}
    >
      {headerWrap ? headerWrap(header) : header}
      <CollapsibleContent>
        <SidebarGroupContent className="flex flex-col gap-1">{children}</SidebarGroupContent>
      </CollapsibleContent>
    </Collapsible>
  )
}
