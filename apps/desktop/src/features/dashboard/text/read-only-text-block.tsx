import {
  createElement,
  Fragment,
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { Lexer, type Token, type Tokens } from 'marked'
import { withLiveValuesAs } from '@etlo/live-value'
import { LiveValueChip } from '~/features/dashboard/text/live-value-chip'
import { TEXT_BLOCK_SURFACE, TEXT_BLOCK_TYPOGRAPHY } from '~/features/dashboard/text/text-typography'
import type { TextBlockDef } from '~/lib/engine'
import { cn } from '~/lib/cn'

export interface TextActivationCoords {
  readonly x: number
  readonly y: number
}

const STAND_IN_OPEN = '\uE000'
const STAND_IN_FILL = '\uE001'
const STAND_IN_CLOSE = '\uE002'
const STAND_IN_GLOBAL = /\uE000(\d+)\uE001*\uE002/g
const STAND_IN_SPLIT = /\uE000(\d+)\uE001*\uE002/

const ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
}

const ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi
const BR_HTML_RE = /^<br\s*\/?>$/i
const BLOCKED_SCHEME_RE = /^(?:javascript|vbscript|data):/i
const EXPLICIT_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

function standIn(index: number, length: number): string {
  const open = `${STAND_IN_OPEN}${index}`
  return open + STAND_IN_FILL.repeat(Math.max(0, length - open.length - 1)) + STAND_IN_CLOSE
}

function restoreLiteral(text: string, sources: readonly string[]): string {
  return text.replace(STAND_IN_GLOBAL, (_match, index: string) => sources[Number(index)] ?? '')
}

function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(ENTITY_RE, (match, entity: string) => {
    const lower = entity.toLowerCase()
    const named = ENTITY_MAP[lower]
    if (named !== undefined) return named
    if (lower.startsWith('#x')) {
      const cp = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match
    }
    if (lower.startsWith('#')) {
      const cp = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match
    }
    return match
  })
}

function safeHref(raw: string): string | null {
  const trimmed = decodeHtmlEntities(raw).trim()
  if (!trimmed || BLOCKED_SCHEME_RE.test(trimmed)) return null
  if (/^www\./i.test(trimmed)) return `https://${trimmed}`
  if (EXPLICIT_SCHEME_RE.test(trimmed)) {
    return /^(?:https?|mailto|tel):/i.test(trimmed) ? trimmed : null
  }
  return trimmed
}

function splitLiveValues(text: string, sources: readonly string[], keyPrefix: string): ReactNode[] {
  const decoded = decodeHtmlEntities(text)
  const parts = decoded.split(STAND_IN_SPLIT)
  const out: ReactNode[] = []
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? ''
    if (i % 2 === 0) {
      if (part !== '') out.push(part)
    } else {
      out.push(<LiveValueChip key={`${keyPrefix}-lv-${i}`} source={sources[Number(part)] ?? ''} />)
    }
  }
  return out
}

function renderLinkToken(token: Tokens.Link, sources: readonly string[], key: string): ReactNode {
  const href = safeHref(restoreLiteral(token.href, sources))
  const children = renderInlineTokens(token.tokens, sources, `${key}-l`)
  if (!href) return <Fragment key={key}>{children}</Fragment>
  return (
    <a key={key} href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

function renderImageToken(token: Tokens.Image, sources: readonly string[], key: string): ReactNode {
  const src = safeHref(restoreLiteral(token.href, sources))
  const alt = decodeHtmlEntities(restoreLiteral(token.text, sources))
  if (!src) return alt
  return <img key={key} src={src} alt={alt} />
}

function renderInlineToken(token: Token, sources: readonly string[], key: string): ReactNode {
  switch (token.type) {
    case 'text': {
      const textToken = token as Tokens.Text
      if (textToken.tokens?.length) {
        return <Fragment key={key}>{renderInlineTokens(textToken.tokens, sources, key)}</Fragment>
      }
      return <Fragment key={key}>{splitLiveValues(textToken.text, sources, key)}</Fragment>
    }
    case 'escape':
      return <Fragment key={key}>{splitLiveValues((token as Tokens.Escape).text, sources, key)}</Fragment>
    case 'strong':
      return <strong key={key}>{renderInlineTokens((token as Tokens.Strong).tokens, sources, key)}</strong>
    case 'em':
      return <em key={key}>{renderInlineTokens((token as Tokens.Em).tokens, sources, key)}</em>
    case 'del':
      return <s key={key}>{renderInlineTokens((token as Tokens.Del).tokens, sources, key)}</s>
    case 'codespan':
      return (
        <code key={key}>{decodeHtmlEntities(restoreLiteral((token as Tokens.Codespan).text, sources))}</code>
      )
    case 'br':
      return <br key={key} />
    case 'html': {
      const raw = (token as Tokens.HTML).raw.trim()
      return BR_HTML_RE.test(raw) ? <br key={key} /> : null
    }
    case 'link':
      return renderLinkToken(token as Tokens.Link, sources, key)
    case 'image':
      return renderImageToken(token as Tokens.Image, sources, key)
    default:
      return null
  }
}

function renderInlineTokens(
  tokens: readonly Token[] | undefined,
  sources: readonly string[],
  keyPrefix: string,
): ReactNode[] {
  if (!tokens?.length) return []
  return tokens.map((token, index) => renderInlineToken(token, sources, `${keyPrefix}-${index}`))
}

function renderHeading(token: Tokens.Heading, sources: readonly string[], key: string): ReactNode {
  const level = Math.min(6, Math.max(1, token.depth))
  return createElement(`h${level}`, { key }, renderInlineTokens(token.tokens, sources, key))
}

function renderTable(token: Tokens.Table, sources: readonly string[], key: string): ReactNode {
  const columnCount = token.header.length
  return (
    <div key={key} className="tableWrapper">
      <table>
        <thead>
          <tr>
            {token.header.map((cell, ci) => (
              <th key={`${key}-h-${ci}`}>
                <p>{renderInlineTokens(cell.tokens, sources, `${key}-h-${ci}`)}</p>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {token.rows.map((row, ri) => (
            <tr key={`${key}-r-${ri}`}>
              {Array.from({ length: columnCount }, (_, ci) => {
                const cell = row[ci]
                return (
                  <td key={`${key}-r-${ri}-${ci}`}>
                    <p>{cell ? renderInlineTokens(cell.tokens, sources, `${key}-r-${ri}-${ci}`) : null}</p>
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function renderListItemBody(tokens: readonly Token[], sources: readonly string[], key: string): ReactNode[] {
  const out: ReactNode[] = []
  let inlineBuf: Token[] = []
  const flushInline = (suffix: string) => {
    if (inlineBuf.length === 0) return
    out.push(<p key={`${key}-p-${suffix}`}>{renderInlineTokens(inlineBuf, sources, `${key}-${suffix}`)}</p>)
    inlineBuf = []
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const child = tokens[i]
    if (!child || child.type === 'checkbox' || child.type === 'space') continue
    if (child.type === 'text') {
      inlineBuf.push(child)
      continue
    }
    flushInline(`${i}`)
    out.push(renderBlockToken(child, sources, `${key}-b-${i}`))
  }
  flushInline('end')
  return out
}

interface ListGroup {
  readonly task: boolean
  readonly items: Tokens.ListItem[]
}

function splitListGroups(items: readonly Tokens.ListItem[]): ListGroup[] {
  const groups: ListGroup[] = []
  for (const item of items) {
    const task = Boolean(item.task)
    const prev = groups[groups.length - 1]
    if (prev && prev.task === task) prev.items.push(item)
    else groups.push({ task, items: [item] })
  }
  return groups
}

function renderList(token: Tokens.List, sources: readonly string[], key: string): ReactNode {
  const groups = splitListGroups(token.items)
  return (
    <Fragment key={key}>
      {groups.map((group, gi) => {
        const groupKey = `${key}-g-${gi}`
        if (group.task) {
          return (
            <ul key={groupKey} data-type="taskList">
              {group.items.map((item, ii) => (
                <li key={`${groupKey}-${ii}`} data-type="taskItem" data-checked={Boolean(item.checked)}>
                  <label aria-label="Task item">
                    <input type="checkbox" checked={Boolean(item.checked)} readOnly tabIndex={-1} />
                  </label>
                  <div>{renderListItemBody(item.tokens, sources, `${groupKey}-${ii}`)}</div>
                </li>
              ))}
            </ul>
          )
        }
        const items = group.items.map((item, ii) => (
          <li key={`${groupKey}-${ii}`}>{renderListItemBody(item.tokens, sources, `${groupKey}-${ii}`)}</li>
        ))
        if (token.ordered) {
          const start = typeof token.start === 'number' && token.start !== 1 ? token.start : undefined
          return (
            <ol key={groupKey} start={start}>
              {items}
            </ol>
          )
        }
        return <ul key={groupKey}>{items}</ul>
      })}
    </Fragment>
  )
}

function renderBlockToken(token: Token, sources: readonly string[], key: string): ReactNode {
  switch (token.type) {
    case 'space':
      return null
    case 'heading':
      return renderHeading(token as Tokens.Heading, sources, key)
    case 'paragraph':
      return <p key={key}>{renderInlineTokens((token as Tokens.Paragraph).tokens, sources, key)}</p>
    case 'blockquote':
      return (
        <blockquote key={key}>
          {renderBlockTokens((token as Tokens.Blockquote).tokens, sources, key)}
        </blockquote>
      )
    case 'code': {
      const code = token as Tokens.Code
      const lang = code.lang?.trim()
      return (
        <pre key={key}>
          <code className={lang ? `language-${lang}` : undefined}>{restoreLiteral(code.text, sources)}</code>
        </pre>
      )
    }
    case 'hr':
      return createElement('hr', { key })
    case 'list':
      return renderList(token as Tokens.List, sources, key)
    case 'table':
      return renderTable(token as Tokens.Table, sources, key)
    case 'html': {
      const raw = (token as Tokens.HTML).raw.trim()
      return BR_HTML_RE.test(raw) ? (
        <p key={key}>
          <br />
        </p>
      ) : null
    }
    case 'text':
      return <p key={key}>{renderInlineToken(token, sources, key)}</p>
    default:
      return null
  }
}

function renderBlockTokens(
  tokens: readonly Token[] | undefined,
  sources: readonly string[],
  keyPrefix: string,
): ReactNode[] {
  if (!tokens?.length) return []
  return tokens.map((token, index) => renderBlockToken(token, sources, `${keyPrefix}-${index}`))
}

const TOKEN_CACHE_LIMIT = 200
const tokenCache = new Map<string, { tokens: readonly Token[]; sources: readonly string[] }>()

function parseReadOnlyMarkdown(markdown: string): { tokens: readonly Token[]; sources: readonly string[] } {
  const cached = tokenCache.get(markdown)
  if (cached) return cached
  const trimmed = markdown.replace(/^(?:[ \t]*\n)+/, '').trimEnd()
  const sources: string[] = []
  const prepared = withLiveValuesAs(trimmed, {
    live: (live) => standIn(sources.push(live.source) - 1, live.source.length),
    prose: (prose) => prose,
  })
  const tokens = prepared ? Lexer.lex(prepared, { gfm: true, breaks: false }) : []
  const parsed = { tokens, sources }
  if (tokenCache.size >= TOKEN_CACHE_LIMIT) {
    const oldest = tokenCache.keys().next().value
    if (oldest !== undefined) tokenCache.delete(oldest)
  }
  tokenCache.set(markdown, parsed)
  return parsed
}

function hasTextSelection(): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false
  const selection = window.getSelection()
  return Boolean(selection && !selection.isCollapsed && selection.toString().length > 0)
}

interface ReadOnlyTextBlockProps {
  block: TextBlockDef
  onActivate?: (coords: TextActivationCoords | null) => void
}

export const ReadOnlyTextBlock = memo(function ReadOnlyTextBlock({
  block,
  onActivate,
}: ReadOnlyTextBlockProps) {
  const { tokens, sources } = parseReadOnlyMarkdown(block.markdown)

  function handleClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (!onActivate) return
    const target = event.target as HTMLElement | null
    if (target?.closest('a, [data-slot="live-value"]')) return
    if (hasTextSelection()) return
    onActivate({ x: event.clientX, y: event.clientY })
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!onActivate || event.target !== event.currentTarget) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    onActivate(null)
  }

  const content = renderBlockTokens(tokens, sources, block.id)

  if (!onActivate) {
    return (
      <div className="relative">
        <div data-text-block-readonly="" className={cn(TEXT_BLOCK_TYPOGRAPHY, 'min-h-10 -mx-1 px-1 py-2')}>
          {content}
        </div>
      </div>
    )
  }

  return (
    <div className="relative">
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- read-only prose block upgrades to TipTap on click or Enter/Space without eating link clicks or drag selection */}
      <div
        role="textbox"
        aria-multiline="true"
        aria-label="Text block"
        tabIndex={0}
        data-text-block-readonly=""
        className={cn(TEXT_BLOCK_TYPOGRAPHY, TEXT_BLOCK_SURFACE)}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
      >
        {content}
      </div>
    </div>
  )
})
