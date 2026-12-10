import type { CallExpression, ImportDeclaration, Literal, Node, Program, TemplateElement } from 'estree'
import { HELD_AT_SCHEMA, heldEntry } from './held.ts'
import type { Rule, RuleContext } from './index.ts'

const START = '(?:^|[\\s:\'"`!])'
const END = '(?:$|[\\s\'"`!])'
const SPACING = '(?:p[xytblrse]?|m[xytblrse]?|gap(?:-[xy])?|space-[xy])'
const NEUTRAL = '(?:foreground|muted-foreground|border|muted|accent|secondary|input|card)'
const STATUS_TONE = '(?:destructive|success|warning|info)'

const NEUTRAL_OPACITY =
  'No opacity modifier on a neutral role; use the token for the step: `text-faint-foreground` (third ink level), `border-divider` / `divide-divider` (hairline inside a frame), `bg-subtle` (hover and strips), `bg-muted` (selected and pressed).'

const CHECKS: { trigger: RegExp; pattern: RegExp; message: string }[] = [
  {
    trigger: /-(?:2\.5|3\.5|5|7|9|10|11|14)\b/,
    pattern: new RegExp(`${START}${SPACING}-(?:2\\.5|3\\.5|5|7|9|10|11|14)${END}`),
    message:
      'Spacing comes from the ladder 2, 4, 6, 8, 12, 16, 24, 32, 48px (`0.5`, `1`, `1.5`, `2`, `3`, `4`, `6`, `8`, `12`): 6 icon to label, 8 between siblings, 12 between groups, 16 inside a frame, 24 gutters and sections. Snap an off-ladder step up, never down (apps/desktop/DESIGN.md).',
  },
  {
    trigger: /-\[/,
    pattern: new RegExp(`${START}${SPACING}-\\[\\d*\\.?\\d+(?:px|rem)\\]`),
    message:
      'Use a step of the spacing ladder (`0.5`, `1`, `1.5`, `2`, `3`, `4`, `6`, `8`, `12`) instead of an arbitrary padding, margin or gap (apps/desktop/DESIGN.md).',
  },
  {
    trigger: /\/\d/,
    pattern: new RegExp(`${START}(?:text|bg|border|ring|divide|outline|fill|stroke)-${NEUTRAL}/\\d+${END}`),
    message: NEUTRAL_OPACITY,
  },
  {
    trigger: /\/\d/,
    pattern: new RegExp(`${START}text-${STATUS_TONE}(?:-foreground)?/\\d+${END}`),
    message:
      'No opacity modifier on status ink (`text-destructive-foreground`, `text-success-foreground`, `text-warning-foreground`, `text-info-foreground`): use the full token.',
  },
  {
    trigger: /uppercase|tracking-/,
    pattern: new RegExp(
      `(?:${START}(?<!first-letter:)uppercase|${START}tracking-(?:wide|wider|widest)|${START}tracking-\\[(?!-0\\.01em\\])[^\\]]+\\])${END}`,
    ),
    message:
      'No uppercase, wide tracking, or arbitrary tracking other than `tracking-[-0.01em]`: a group label is `GroupLabel` from `~/components/group-label`, a section heading is `Section`.',
  },
  {
    trigger: /text-(?:3xs|base|lg|xl|[3-9]xl)/,
    pattern: new RegExp(`${START}text-(?:3xs|base|lg|xl|[3-9]xl)${END}`),
    message:
      'Chrome text is `text-ui` (13px labels), `text-xs` (12px meta), `text-2xs` (11px counts) or `text-sm font-medium` (14px titles); a document page title is `PageTitle`. Hierarchy comes from ink (`text-foreground`, `text-muted-foreground`, `text-faint-foreground`), not size.',
  },
  {
    trigger: /font-(?:bold|extrabold|black)/,
    pattern: new RegExp(`${START}font-(?:bold|extrabold|black)${END}`),
    message:
      'Weights are 400 and 500 (`font-medium`); `font-semibold` only on display numerals and markdown headings.',
  },
  {
    trigger: /duration-/,
    pattern: new RegExp(`${START}duration-(?:2[0-9][1-9]|2[1-9]\\d|[3-9]\\d\\d|\\d{4,})${END}`),
    message:
      'Durations stay at or under 200ms (`duration-100`, `duration-150`, `duration-200`); rows and menu items change instantly.',
  },
]

const RAW_ELEMENT_MESSAGES: Record<string, string> = {
  button:
    'Use `Button` from `~/components/ui/button` or, for a clickable row, `ItemButton` from `~/components/ui/item` instead of a raw `<button>`.',
  h1: 'A view title is `PageHeaderTitle` in the `PageHeader` bar, or `PageTitle` from `~/components/page-title` on a document page, not a raw `<h1>`.',
  h2: 'A section heading is `Section` and the title of a pane or panel is `SectionTitle`, both from `~/components/section`, not a raw `<h2>`.',
  h3: 'A section heading is `Section` and a title inside one is `SectionTitle level={3}`, both from `~/components/section`; a group label is `GroupLabel` from `~/components/group-label`, not a raw `<h3>`.',
  h4: 'A group label is `GroupLabel` from `~/components/group-label`, not a raw `<h4>`.',
}

const NATIVE_TITLE_EXEMPT = new Set(['iframe', 'abbr', 'svg'])

const NATIVE_TITLE =
  'No native `title=` tooltip: an icon-only `Button` takes `tooltip="Label"`, anything else wraps in `Tooltip` from `~/components/ui/tooltip`.'

const PRIMITIVES = '~/components/ui/'

type JsxAttrLike = {
  type: string
  name?: { name?: string }
  value?: { type: string; value?: unknown; expression?: Node } | null
}

type JsxOpeningLike = {
  name?: { type: string; name?: string }
  attributes?: JsxAttrLike[]
}

const ICON_BUTTON_SIZES = new Set(['icon', 'icon-sm', 'icon-xs'])
const LOCALE_FORMAT_METHODS = new Set(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'])

interface Finding {
  node: Node
  message: string
}

interface FileKind {
  inFeature: boolean
  inPrimitive: boolean
  primitives: Set<string>
}

function classFindings(node: Node, text: string, inPrimitive: boolean): Finding[] {
  const found: Finding[] = []
  for (const { trigger, pattern, message } of CHECKS) {
    if (inPrimitive && message === NEUTRAL_OPACITY) {
      continue
    }
    if (trigger.test(text) && pattern.test(text)) found.push({ node, message })
  }
  if (text.includes('data-closed:animate-out') && !text.includes('data-closed:fill-mode-forwards')) {
    found.push({
      node,
      message:
        'Pair `data-closed:animate-out` with `data-closed:fill-mode-forwards` so exiting overlays stay at opacity 0 until unmounted.',
    })
  }
  return found
}

function hasAttribute(node: JsxOpeningLike, name: string) {
  return (node.attributes ?? []).some((attr) => attr.type === 'JSXAttribute' && attr.name?.name === name)
}

function stringValueOf(value: JsxAttrLike['value']): string | undefined {
  if (!value) return undefined
  if (value.type === 'Literal') return typeof value.value === 'string' ? value.value : undefined
  const expr = value.type === 'JSXExpressionContainer' ? value.expression : undefined
  return expr?.type === 'Literal' && typeof expr.value === 'string' ? expr.value : undefined
}

function staticStringAttr(node: JsxOpeningLike, name: string): string | undefined {
  const attr = (node.attributes ?? []).find(
    (item) => item.type === 'JSXAttribute' && item.name?.name === name,
  )
  return attr ? stringValueOf(attr.value) : undefined
}

function hasSpreadAttr(node: JsxOpeningLike) {
  return (node.attributes ?? []).some((attr) => attr.type === 'JSXSpreadAttribute')
}

function isUnlabeledIconButton(node: JsxOpeningLike, tagName: string, inPrimitive: boolean) {
  if (inPrimitive || tagName !== 'Button' || hasSpreadAttr(node)) return false
  const size = staticStringAttr(node, 'size')
  if (!size || !ICON_BUTTON_SIZES.has(size)) return false
  return !hasAttribute(node, 'aria-label') && !hasAttribute(node, 'tooltip')
}

function isLocaleFormatCall(node: CallExpression) {
  const { callee } = node
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier' &&
    LOCALE_FORMAT_METHODS.has(callee.property.name)
  )
}

function showsNativeTitle(node: JsxOpeningLike, tagName: string, primitives: Set<string>) {
  if (!hasAttribute(node, 'title')) return false
  if (/^[a-z]/.test(tagName)) return !NATIVE_TITLE_EXEMPT.has(tagName)
  return primitives.has(tagName)
}

function elementMessages(node: JsxOpeningLike, tagName: string, file: FileKind): string[] {
  const messages: string[] = []
  if (showsNativeTitle(node, tagName, file.primitives)) messages.push(NATIVE_TITLE)
  if (hasAttribute(node, 'asChild')) {
    messages.push('Use UI SDK `render={<Button />}` instead of Radix `asChild`.')
  }
  if (isUnlabeledIconButton(node, tagName, file.inPrimitive)) {
    messages.push('Every icon-only `Button` needs `aria-label` or `tooltip="Label"`.')
  }
  if (tagName.endsWith('Icon') && hasAttribute(node, 'strokeWidth')) {
    messages.push(
      'Icons keep their default stroke; drop `strokeWidth` so every icon in the app has one weight.',
    )
  }
  const raw = file.inFeature ? RAW_ELEMENT_MESSAGES[tagName] : undefined
  if (raw) messages.push(raw)
  return messages
}

function reportFindings(context: RuleContext, findings: readonly Finding[], program: Program) {
  const held = heldEntry(context)
  const bound =
    held === undefined ? '' : ` This file has ${findings.length} such findings and is held at ${held}.`
  for (const { node, message } of findings.slice(held ?? 0)) {
    context.report({ node, message: `${message}${bound}` })
  }
  if (held !== undefined && findings.length < held) {
    const change = findings.length > 0 ? `lower its entry to ${findings.length}` : 'remove its entry'
    context.report({
      node: findings[0]?.node ?? program,
      message:
        `This file has ${findings.length} design-value findings, and \`etlo/design-values\` in ` +
        `.oxlintrc.json holds it at ${held}. An entry only shrinks: ${change}.`,
    })
  }
}

export const designValues: Rule = {
  meta: {
    schema: [{ type: 'object', properties: { heldAt: HELD_AT_SCHEMA }, additionalProperties: false }],
  },
  create(context) {
    const filename = context.filename.replaceAll('\\', '/')
    if (/\.test\.tsx?$/.test(filename)) return {}
    const file: FileKind = {
      inFeature: filename.includes('/features/'),
      inPrimitive: filename.includes('/components/ui/'),
      primitives: new Set(),
    }
    const findings: Finding[] = []
    return {
      ImportDeclaration(node: ImportDeclaration) {
        if (!String(node.source.value).startsWith(PRIMITIVES)) return
        for (const specifier of node.specifiers) file.primitives.add(specifier.local.name)
      },
      Literal(node: Literal) {
        if (typeof node.value === 'string') {
          findings.push(...classFindings(node, node.value, file.inPrimitive))
        }
      },
      TemplateElement(node: TemplateElement) {
        findings.push(...classFindings(node, node.value.raw, file.inPrimitive))
      },
      JSXOpeningElement(rawNode: Node) {
        const node = rawNode as JsxOpeningLike
        const tagName = node.name?.type === 'JSXIdentifier' ? node.name.name : undefined
        if (!tagName) return
        for (const message of elementMessages(node, tagName, file)) findings.push({ node: rawNode, message })
      },
      CallExpression(node: CallExpression) {
        if (!file.inFeature || !isLocaleFormatCall(node)) return
        findings.push({
          node,
          message: 'Format numbers and dates through `~/lib/format` instead of inline `toLocale*String`.',
        })
      },
      'Program:exit'(program: Program) {
        reportFindings(context, findings, program)
      },
    }
  },
}
