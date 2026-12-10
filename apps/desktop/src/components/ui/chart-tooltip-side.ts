export const TOOLTIP_POINT_GAP_PX = 10

export type TooltipSide =
  | { side: 'right-of-point'; fromLeftPx: number }
  | { side: 'left-of-point'; fromRightPx: number }

export function tooltipSide(activePointXPx: number, chartWidthPx: number, markRadiusPx = 0): TooltipSide {
  const gapPx = markRadiusPx + TOOLTIP_POINT_GAP_PX
  if (activePointXPx <= chartWidthPx / 2) {
    return { side: 'right-of-point', fromLeftPx: activePointXPx + gapPx }
  }
  return { side: 'left-of-point', fromRightPx: chartWidthPx - activePointXPx + gapPx }
}
