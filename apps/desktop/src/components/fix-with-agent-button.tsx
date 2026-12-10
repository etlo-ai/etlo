import { ChevronDownIcon } from 'lucide-react'
import { AgentIcon } from '~/components/agent-icon'
import { Button } from '~/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'

interface FixWithAgentButtonProps {
  onFix: () => void
  pending?: boolean
}

export function FixWithAgentButton({ onFix, pending = false }: FixWithAgentButtonProps) {
  return (
    <Button variant="outline" size="sm" className="shrink-0" pending={pending} onClick={onFix}>
      <AgentIcon data-icon="inline-start" />
      Fix
    </Button>
  )
}

interface FixWithAgentMenuProps {
  targets: readonly string[]
  onFix: (target: string) => void
  pending?: boolean
}

export function FixWithAgentMenu({ targets, onFix, pending = false }: FixWithAgentMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="outline" size="sm" className="shrink-0" pending={pending}>
            <AgentIcon data-icon="inline-start" />
            Fix
            <ChevronDownIcon data-icon="inline-end" />
          </Button>
        }
      />
      <DropdownMenuContent align="end" className="w-max">
        {targets.map((target) => (
          <DropdownMenuItem key={target} onClick={() => onFix(target)}>
            <span className="font-mono">{target}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
