import type { ReactNode } from 'react'
import { ChevronRightIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'

export function Fold({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <Collapsible className="flex flex-col items-start gap-2 text-xs">
      <CollapsibleTrigger render={<Button type="button" variant="plain" size="inline" />}>
        <ChevronRightIcon className="size-3 transition-transform group-aria-expanded/button:rotate-90" />
        {label}
      </CollapsibleTrigger>
      <CollapsibleContent className="w-full min-w-0">{children}</CollapsibleContent>
    </Collapsible>
  )
}
