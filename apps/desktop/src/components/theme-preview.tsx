import type { CSSProperties } from 'react'
import { resolveTheme, type ColorRoleName, type Theme, type ThemeAppearance } from '@etlo/theme'
import { cn } from '~/lib/cn'

interface ThemePreviewProps {
  theme: Theme
  appearance: ThemeAppearance
  className?: string
}

export function ThemePreview({ theme, appearance, className }: ThemePreviewProps) {
  const { colors } = resolveTheme(theme, appearance)
  const fill = (role: ColorRoleName): CSSProperties => ({ background: colors[role] })
  const line = `1px solid ${colors.border}`
  return (
    <span
      aria-hidden
      className={cn('flex overflow-hidden rounded-md', className)}
      style={{ ...fill('sidebar'), border: line }}
    >
      <span className="flex w-[26%] flex-col gap-[7%] px-[5%] py-[9%]">
        <span className="size-2 rounded-full" style={fill('sidebar-primary')} />
        <span className="h-1 w-full rounded-full" style={fill('sidebar-accent')} />
        <span className="h-1 w-3/4 rounded-full opacity-40" style={fill('sidebar-foreground')} />
        <span className="h-1 w-2/3 rounded-full opacity-40" style={fill('sidebar-foreground')} />
      </span>
      <span
        className="my-[4%] mr-[4%] flex flex-1 flex-col gap-[8%] rounded-sm p-[6%]"
        style={{ ...fill('background'), border: line }}
      >
        <span className="h-1.5 w-2/5 rounded-full" style={fill('foreground')} />
        <span className="h-1 w-3/5 rounded-full" style={fill('muted-foreground')} />
        <span
          className="flex min-h-0 flex-1 items-end gap-[6%] rounded-sm p-[7%]"
          style={{ ...fill('card'), border: line }}
        >
          <span className="h-2/5 flex-1 rounded-[1px]" style={fill('chart-1')} />
          <span className="h-4/5 flex-1 rounded-[1px]" style={fill('chart-2')} />
          <span className="h-3/5 flex-1 rounded-[1px]" style={fill('chart-3')} />
          <span className="h-full flex-1 rounded-[1px]" style={fill('chart-1')} />
        </span>
        <span className="h-2 w-1/3 self-end rounded-full" style={fill('primary')} />
      </span>
    </span>
  )
}
