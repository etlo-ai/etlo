export interface ToolbarSurroundings {
  block: { left: number; height: number }
  canvas: { left: number; right: number }
  toolbar: { width: number; height: number }
  tag?: { left: number }
  firstLine?: { right: number }
}

const CLEARANCE_PX = 8

export function toolbarPlacement({ block, canvas, toolbar, tag, firstLine }: ToolbarSurroundings) {
  const leftmost = canvas.left - block.left
  const rightmost = canvas.right - block.left - toolbar.width
  let x = Math.max(leftmost, Math.min(0, rightmost))
  if (firstLine && block.left + x < firstLine.right + CLEARANCE_PX) {
    x = Math.max(leftmost, Math.min(firstLine.right + CLEARANCE_PX - block.left, rightmost))
  }
  const y = -toolbar.height / 2
  if (!tag || block.left + x + toolbar.width + CLEARANCE_PX <= tag.left) return { x, y }
  const besideTag = tag.left - CLEARANCE_PX - toolbar.width - block.left
  if (besideTag >= leftmost) return { x: besideTag, y }
  return { x, y: block.height - toolbar.height / 2 }
}
