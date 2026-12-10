import type { Literal, Node, TemplateElement } from 'estree'
import type { Rule, RuleContext } from './index.ts'

const CHECKS: { pattern: RegExp; message: string }[] = [
  {
    pattern: /(?:^|[\s:'"`])text-\[\d*\.?\d+(?:px|rem)\]/,
    message:
      'Use a type-scale token instead of a fixed text size: `text-3xs` (10px), `text-2xs` (11px), `text-xs` (12px), `text-ui` (13px), `text-sm` (14px headings) or `text-read` (15px). Sizes relative to the parent (`text-[0.9em]`) are fine.',
  },
  {
    pattern: /(?:^|[\s:'"`])leading-\[\d+px\]/,
    message:
      'Use a Tailwind line-height token (`leading-none`, `leading-tight`, `leading-snug`, `leading-normal`, `leading-relaxed`) instead of a fixed pixel line-height.',
  },
  {
    pattern: /(?:^|[\s:'"`])rounded-\[(?:[2-9]|\d{2,})px\]/,
    message:
      'Use a theme radius token (`rounded-xs`, `rounded`, `rounded-sm`, `rounded-md`, `rounded-lg`, `rounded-xl`) instead of a fixed pixel radius.',
  },
]

function check(context: RuleContext, node: Node, text: string) {
  for (const { pattern, message } of CHECKS) {
    if (pattern.test(text)) context.report({ node, message })
  }
}

export const typeScale: Rule = {
  create(context) {
    return {
      Literal(node: Literal) {
        if (typeof node.value === 'string') check(context, node, node.value)
      },
      TemplateElement(node: TemplateElement) {
        check(context, node, node.value.raw)
      },
    }
  },
}
