import { themeCssProblems, type Theme } from '@etlo/theme'
import type { BeyondColors } from '~/lib/trust-screens'

type RuleKind =
  | 'style'
  | 'declarations'
  | 'media'
  | 'supports'
  | 'container'
  | 'layer-block'
  | 'layer-statement'
  | 'keyframes'
  | 'keyframe'
  | 'font-face'
  | 'property'
  | 'scope'
  | 'starting-style'
  | 'import'
  | 'other'

export interface ParsedRule {
  kind: RuleKind
  text: string
  rules: ParsedRule[]
}

export interface KeptRule {
  kept: boolean
  rules: KeptRule[]
}

const DROPPED_KINDS = new Set<RuleKind>(['import', 'other'])

export function keptRules(rules: readonly ParsedRule[]): KeptRule[] {
  return rules.map((rule) => {
    const kept = !DROPPED_KINDS.has(rule.kind) && themeCssProblems(rule.text).length === 0
    return { kept, rules: kept ? keptRules(rule.rules) : [] }
  })
}

export interface ThemeCssWhere {
  localPage: boolean
  switchedOn: boolean
  beyond: BeyondColors
}

export function drawnThemeCss(theme: Theme, where: ThemeCssWhere): string | undefined {
  const { css } = theme
  if (!where.localPage || !where.switchedOn || !where.beyond.css) return undefined
  return css === undefined || css.trim() === '' ? undefined : css
}

function parsedRule(rule: CSSRule): ParsedRule {
  const inside = (list: CSSRuleList | undefined) => [...(list ?? [])].map(parsedRule)
  if (rule instanceof CSSStyleRule) {
    return { kind: 'style', text: rule.style.cssText, rules: inside(rule.cssRules) }
  }
  if (rule instanceof CSSMediaRule) {
    return { kind: 'media', text: rule.conditionText, rules: inside(rule.cssRules) }
  }
  if (rule instanceof CSSSupportsRule) {
    return { kind: 'supports', text: rule.conditionText, rules: inside(rule.cssRules) }
  }
  if (rule instanceof CSSContainerRule) {
    return { kind: 'container', text: rule.conditionText, rules: inside(rule.cssRules) }
  }
  if (rule instanceof CSSLayerBlockRule) {
    return { kind: 'layer-block', text: rule.name, rules: inside(rule.cssRules) }
  }
  if (rule instanceof CSSLayerStatementRule) {
    return { kind: 'layer-statement', text: rule.nameList.join(', '), rules: [] }
  }
  if (rule instanceof CSSKeyframesRule) {
    return { kind: 'keyframes', text: rule.name, rules: inside(rule.cssRules) }
  }
  if (rule instanceof CSSKeyframeRule) return { kind: 'keyframe', text: rule.style.cssText, rules: [] }
  if (rule instanceof CSSFontFaceRule) return { kind: 'font-face', text: rule.style.cssText, rules: [] }
  if (rule instanceof CSSPropertyRule) return { kind: 'property', text: rule.initialValue ?? '', rules: [] }
  if (rule instanceof CSSImportRule) return { kind: 'import', text: rule.href, rules: [] }
  const name = rule.constructor.name
  const held = rule as CSSRule & {
    style?: CSSStyleDeclaration
    cssRules?: CSSRuleList
    start?: string | null
  }
  if (name === 'CSSNestedDeclarations') {
    return { kind: 'declarations', text: held.style?.cssText ?? '', rules: [] }
  }
  if (name === 'CSSScopeRule') return { kind: 'scope', text: held.start ?? '', rules: inside(held.cssRules) }
  if (name === 'CSSStartingStyleRule') {
    return { kind: 'starting-style', text: '', rules: inside(held.cssRules) }
  }
  return { kind: 'other', text: rule.cssText, rules: [] }
}

type RuleHolder = { cssRules: CSSRuleList; deleteRule: (index: number) => void }

function isRuleHolder(rule: CSSRule): rule is CSSRule & RuleHolder {
  return 'cssRules' in rule && 'deleteRule' in rule
}

function prune(holder: RuleHolder, kept: readonly KeptRule[]) {
  for (let index = kept.length - 1; index >= 0; index--) {
    const rule = holder.cssRules[index]
    const decision = kept[index]
    if (!rule || !decision) continue
    if (!decision.kept) {
      if (rule instanceof CSSKeyframeRule && holder instanceof CSSKeyframesRule) {
        holder.deleteRule(rule.keyText)
      } else {
        holder.deleteRule(index)
      }
    } else if (isRuleHolder(rule)) {
      prune(rule, decision.rules)
    }
  }
}

function keptWhole(rule: CSSRule): boolean {
  const whole = (kept: KeptRule): boolean => kept.kept && kept.rules.every(whole)
  const decision = keptRules([parsedRule(rule)])[0]
  return decision !== undefined && whole(decision)
}

// CSS: a sheet's deleteRule refuses an @namespace rule while the sheet holds other rules.
function themeStyleSheet(css: string): CSSStyleSheet {
  const parsed = new CSSStyleSheet()
  parsed.replaceSync(css)
  const kept = keptRules([...parsed.cssRules].map(parsedRule))
  const sheet = new CSSStyleSheet()
  for (const [index, rule] of [...parsed.cssRules].entries()) {
    const decision = kept[index]
    if (!decision?.kept) continue
    try {
      if (isRuleHolder(rule)) prune(rule, decision.rules)
      const at = sheet.insertRule(rule.cssText, sheet.cssRules.length)
      const inserted = sheet.cssRules[at]
      if (!inserted || !keptWhole(inserted)) sheet.deleteRule(at)
    } catch (error) {
      // oxlint-disable-next-line no-console -- reports a rejected theme CSS rule to theme authors in DevTools
      console.warn('A rule of the theme’s CSS was left out:', error)
    }
  }
  return sheet
}

const drawnSheets = new WeakMap<Document, { css: string; sheet: CSSStyleSheet }>()

export function drawThemeCss(document: Document, css: string | undefined) {
  const held = drawnSheets.get(document)
  if (held?.css === css) return
  const others = document.adoptedStyleSheets.filter((sheet) => sheet !== held?.sheet)
  if (css === undefined) {
    drawnSheets.delete(document)
    document.adoptedStyleSheets = others
    return
  }
  const sheet = themeStyleSheet(css)
  drawnSheets.set(document, { css, sheet })
  document.adoptedStyleSheets = [...others, sheet]
}
