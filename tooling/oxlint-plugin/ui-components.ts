import type { Literal, Node, TemplateElement } from 'estree'
import type { Rule, RuleContext } from './index.ts'

const TONE = '(?:destructive|warning|success|info)'

const HAND_BUILT: { pattern: RegExp; message: string }[] = [
  {
    pattern: new RegExp(`(?=.*(?:^|[\\s:])border-${TONE}/\\d+)(?=.*(?:^|[\\s:])bg-${TONE}/\\d+)`),
    message:
      'A tinted box with a tone border is a notice: use `Alert` from `~/components/ui/alert` with `variant="destructive" | "warning" | "success" | "info"` (or a `Badge` variant for a pill).',
  },
  {
    pattern:
      /(?=.*(?:^|[\s:])bg-muted(?:\/(?:[4-9]\d|100))?(?:$|[\s:]))(?=.*(?:^|[\s:])rounded-(?:md|lg)(?:$|[\s:]))(?=.*(?:^|[\s:])border(?:$|[\s:]))(?=.*(?:^|[\s:])px-3(?:$|[\s:]))(?=.*(?:^|[\s:])py-2(?:$|[\s:]))/,
    message:
      'A muted bordered notice box belongs on `Alert` with `variant="muted"` from `~/components/ui/alert`.',
  },
  {
    pattern:
      /(?=.*(?:^|[\s:])bg-card(?:$|[\s:]))(?=.*(?:^|[\s:])rounded-lg(?:$|[\s:]))(?=.*(?:^|[\s:])border(?:$|[\s:]))/,
    message:
      'Use `Card` from `~/components/ui/card` instead of a hand-built `bg-card rounded-lg border` box so glass backdrops and card rings apply uniformly.',
  },
  {
    pattern:
      /(?=.*(?:^|[\s:])rounded-xl(?:$|[\s:]))(?=.*(?:^|[\s:])border(?:$|[\s:]))(?=.*(?:^|[\s:])overflow-hidden(?:$|[\s:]))(?=.*(?:^|[\s:])bg-(?:background|card)(?:$|[\s:]))/,
    message:
      'Use `Panel` (`PanelHeader`, `PanelFooter`) from `~/components/ui/panel` instead of a hand-built `rounded-xl border overflow-hidden` frame.',
  },
  {
    pattern:
      /(?=.*(?:^|[\s:])bg-popover(?:$|[\s:]))(?=.*(?:^|[\s:])ring-popover-outline(?:$|[\s:]))(?=.*(?:^|[\s:])shadow-(?:md|2xl)(?:$|[\s:]))/,
    message:
      'Import `POPUP_SURFACE` or `MODAL_SURFACE` from `~/components/ui/surface` instead of writing literal popover/modal surface classes.',
  },
]

const CURSOR_POINTER = /(?:^|[\s:'"`])cursor-pointer(?:$|[\s:'"`])/
const CURSOR_POINTER_MESSAGE =
  'Desktop chrome omits `cursor-pointer` (apps/desktop/DESIGN.md); reserve pointer cursors for interactive dashboard data marks.'

const STYLE_GUARDRAILS: { trigger: string; pattern: RegExp; message: string }[] = [
  {
    trigger: 'transition-all',
    pattern: /(?:^|[\s:'"`])transition-all(?:$|[\s:'"`])/,
    message:
      'Avoid `transition-all` (animates layout/paint indiscriminately). Use `transition-colors`, `transition-opacity`, or `transition-transform`.',
  },
  {
    trigger: 'h-screen',
    pattern: /(?:^|[\s:'"`])h-screen(?:$|[\s:'"`])/,
    message: 'Use `h-full` inside desktop panes or `h-dvh` instead of `h-screen`.',
  },
  {
    trigger: 'animate-spin',
    pattern: /(?:^|[\s:'"`])animate-spin(?:$|[\s:'"`])/,
    message: 'Use `Spinner` from `~/components/ui/spinner` instead of `animate-spin`.',
  },
]

const RAW_TAG_MESSAGES: Record<string, string> = {
  kbd: 'Use `Kbd` from `~/components/ui/kbd` instead of a raw `<kbd>` element.',
  hr: 'Use `Separator` from `~/components/ui/separator` instead of a raw `<hr>` element.',
}

const RAW_ROLE_MESSAGES: Record<string, string> = {
  progressbar:
    'Use `Progress` from `~/components/ui/progress` instead of a hand-built `role="progressbar"` element.',
}

type JsxOpeningLike = {
  type: string
  name?: { type: string; name?: string }
  attributes?: {
    type: string
    name?: { name?: string }
    value?: { type: string; value?: unknown; expression?: Node } | null
  }[]
}

function allowsPointerCursor(filename: string) {
  const normalized = filename.replaceAll('\\', '/')
  return normalized.includes('/features/dashboard/')
}

function checkText(context: RuleContext, node: Node, text: string, pointerAllowed: boolean) {
  if (text.includes('bg-')) {
    for (const { pattern, message } of HAND_BUILT) {
      if (pattern.test(text)) context.report({ node, message })
    }
  }
  for (const { trigger, pattern, message } of STYLE_GUARDRAILS) {
    if (text.includes(trigger) && pattern.test(text)) context.report({ node, message })
  }
  if (!pointerAllowed && text.includes('cursor-pointer') && CURSOR_POINTER.test(text)) {
    context.report({ node, message: CURSOR_POINTER_MESSAGE })
  }
}

function childExpressions(node: Node): Node[] {
  if (node.type === 'TemplateLiteral') return node.expressions
  if (node.type === 'CallExpression') {
    return node.arguments.filter(
      (arg): arg is Exclude<typeof arg, { type: 'SpreadElement' }> => arg.type !== 'SpreadElement',
    )
  }
  if (node.type === 'ConditionalExpression') return [node.consequent, node.alternate]
  if (node.type === 'LogicalExpression' || node.type === 'BinaryExpression') return [node.left, node.right]
  return []
}

function attrStringValue(attr: NonNullable<JsxOpeningLike['attributes']>[number]): string | undefined {
  const { value } = attr
  if (!value) return undefined
  if (value.type === 'Literal') return typeof value.value === 'string' ? value.value : undefined
  if (value.type === 'JSXExpressionContainer' && value.expression?.type === 'Literal') {
    return typeof value.expression.value === 'string' ? value.expression.value : undefined
  }
  return undefined
}

function staticAttrString(node: JsxOpeningLike, name: string): string | undefined {
  for (const attr of node.attributes ?? []) {
    if (attr.type === 'JSXAttribute' && attr.name?.name === name) return attrStringValue(attr)
  }
  return undefined
}

function exprReferencesIdentifier(node: Node | null | undefined, name: string): boolean {
  if (!node) return false
  if (node.type === 'Identifier') return node.name === name
  return childExpressions(node).some((child) => exprReferencesIdentifier(child, name))
}

const BUTTON_HEIGHT_OVERRIDE = /(?:^|[\s:'"`])h-(?:5|5\.5|6|7|7\.5|8|9|10)(?:$|[\s:'"`])/
const FONT_SEMIBOLD = /(?:^|[\s:'"`])font-semibold(?:$|[\s:'"`])/
const CHROME_HEADING_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'DialogTitle',
  'SheetTitle',
  'CardTitle',
  'EmptyTitle',
  'AlertTitle',
  'PageHeaderTitle',
  'PageTitle',
  'SectionTitle',
  'GroupLabel',
  'PopoverTitle',
  'ItemTitle',
])

function exprMatchesPattern(node: Node | null | undefined, pattern: RegExp): boolean {
  if (!node) return false
  if (node.type === 'Literal') return typeof node.value === 'string' && pattern.test(node.value)
  if (node.type === 'TemplateLiteral' && node.quasis.some((q) => pattern.test(q.value.raw))) return true
  return childExpressions(node).some((child) => exprMatchesPattern(child, pattern))
}

function attrMatchesPattern(
  attr: NonNullable<JsxOpeningLike['attributes']>[number],
  pattern: RegExp,
): boolean {
  if (attr.type !== 'JSXAttribute' || attr.name?.name !== 'className' || !attr.value) return false
  if (attr.value.type === 'Literal') {
    return typeof attr.value.value === 'string' && pattern.test(attr.value.value)
  }
  return attr.value.type === 'JSXExpressionContainer' && exprMatchesPattern(attr.value.expression, pattern)
}

function attrUsesIdentifier(attr: NonNullable<JsxOpeningLike['attributes']>[number], name: string): boolean {
  if (attr.type !== 'JSXAttribute' || attr.name?.name !== 'className') return false
  const val = attr.value
  return Boolean(
    val && val.type === 'JSXExpressionContainer' && exprReferencesIdentifier(val.expression, name),
  )
}

function componentPropMessage(node: JsxOpeningLike, tagName: string): string | undefined {
  const attrs = node.attributes ?? []
  if (tagName === 'TabsTrigger' && attrs.some((a) => attrUsesIdentifier(a, 'CHIP_CLASS'))) {
    return 'Use `TabsList variant="bar"` for view and filter tabs instead of individually bordered `CHIP_CLASS` buttons.'
  }
  if (tagName === 'Button' && attrs.some((a) => attrMatchesPattern(a, BUTTON_HEIGHT_OVERRIDE))) {
    return 'Use `<Button size="xs" | "sm" | "default" | "lg">` instead of overriding button height in `className`.'
  }
  if (CHROME_HEADING_TAGS.has(tagName) && attrs.some((a) => attrMatchesPattern(a, FONT_SEMIBOLD))) {
    return 'Use `font-medium` on desktop headings and titles (apps/desktop/DESIGN.md); reserve `font-semibold` for KPI figures.'
  }
  return undefined
}

function jsxElementMessage(node: JsxOpeningLike, tagName: string): string | undefined {
  const tagMessage = RAW_TAG_MESSAGES[tagName]
  if (tagMessage) return tagMessage
  const role = staticAttrString(node, 'role')
  if (role && RAW_ROLE_MESSAGES[role] && /^[a-z]/.test(tagName)) return RAW_ROLE_MESSAGES[role]
  return componentPropMessage(node, tagName)
}

export const uiComponents: Rule = {
  create(context) {
    const pointerAllowed = allowsPointerCursor(context.filename)
    return {
      Literal(node: Literal) {
        if (typeof node.value === 'string') checkText(context, node, node.value, pointerAllowed)
      },
      TemplateElement(node: TemplateElement) {
        checkText(context, node, node.value.raw, pointerAllowed)
      },
      JSXOpeningElement(rawNode: Node) {
        const node = rawNode as JsxOpeningLike
        const tagName = node.name?.type === 'JSXIdentifier' ? node.name.name : undefined
        const message = tagName ? jsxElementMessage(node, tagName) : undefined
        if (message) context.report({ node: rawNode, message })
      },
    }
  },
}
