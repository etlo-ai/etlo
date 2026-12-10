import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from '~/features/shell/sidebar-width-reducer'
import { useSidebarWidth } from '~/features/shell/use-sidebar-width'

export function SidebarResizeHandle() {
  const { width, dragging, handleProps } = useSidebarWidth()
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuemin={MIN_SIDEBAR_WIDTH}
      aria-valuemax={MAX_SIDEBAR_WIDTH}
      aria-valuenow={width}
      data-dragging={dragging || undefined}
      className="absolute top-12 bottom-0 -right-1 z-(--z-sticky) w-2 cursor-col-resize touch-none [-webkit-app-region:no-drag]"
      {...handleProps}
    />
  )
}
