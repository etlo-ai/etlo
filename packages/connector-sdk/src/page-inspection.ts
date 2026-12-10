interface InspectedRoot {
  querySelector(selector: string): InspectedElement | null
  querySelectorAll(selector: string): ArrayLike<InspectedElement>
}

interface InspectedElement extends InspectedRoot {
  tagName: string
  textContent: string | null
  outerHTML: string
  attributes: ArrayLike<{ name: string }>
  getAttribute(name: string): string | null
  removeAttribute(name: string): void
  closest(selector: string): InspectedElement | null
  cloneNode(deep: boolean): unknown
  remove(): void
}

interface InspectedDocument extends InspectedRoot {
  body: InspectedElement | null
  documentElement: InspectedElement | null
}

export type ClickTarget = { link: string } | { control: true } | { refused: string }

export function clickTargetIn(document: InspectedRoot, selector: string, pageUrl: string): ClickTarget {
  const element = document.querySelector(selector)
  if (!element) {
    return { refused: `Nothing on ${pageUrl} matches ${selector}: read the page and pick a selector it has.` }
  }
  const field = element.closest('input, textarea, select, option, [contenteditable]')
  if (field && field.getAttribute('type') !== 'button') {
    return { refused: `${selector} is a form field: inspecting a site types nothing into it.` }
  }
  const link = element.closest('a[href]')
  if (link) {
    const href = link.getAttribute('href') ?? ''
    if (/^\s*javascript:/i.test(href)) {
      return {
        refused: `${selector} is a link that runs a script rather than opening a page: it isn't clicked.`,
      }
    }
    return { link: new URL(href, pageUrl).href }
  }
  const control = element.closest('button, [role=button], input')
  if (!control) {
    return {
      refused: `${selector} is no link or pagination control: only links and pagination controls are clicked.`,
    }
  }
  if (control.closest('form')) {
    return { refused: `${selector} belongs to a form: inspecting a site submits no form.` }
  }
  const words = [control.textContent, control.getAttribute('aria-label'), control.getAttribute('title')]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  const paging = /^(?:\d+|next|previous|prev|older|newer|more|load more|show more|[‹›«»<>←→]+)(?: page)?$/i
  const inPagination = control.closest('nav, [role=navigation], [class*=paginat], [class*=pager]') !== null
  if (!paging.test(words) && !inPagination) {
    return {
      refused:
        `${selector} is a button that doesn't page through a list ("${words.slice(0, 40)}"): only links and ` +
        'pagination controls are clicked, so nothing on the site changes.',
    }
  }
  return { control: true }
}

export interface PageText {
  text: string
  matched: number
  truncated: boolean
}

export function pageTextOf(
  document: InspectedDocument,
  selector: string | undefined,
  limit: number,
): PageText {
  const roots = selector
    ? Array.from(document.querySelectorAll(selector))
    : [document.body ?? document.documentElement].filter((root) => root !== null)
  const parts = roots.map((root) => {
    const copy = root.cloneNode(true) as InspectedElement
    for (const dropped of Array.from(
      copy.querySelectorAll('script, style, noscript, template, svg, canvas, iframe, link, meta'),
    )) {
      dropped.remove()
    }
    for (const element of [copy, ...Array.from(copy.querySelectorAll('*'))]) {
      for (const { name } of Array.from(element.attributes)) {
        const lower = name.toLowerCase()
        if (lower.startsWith('on') || lower === 'style' || lower === 'value' || lower === 'srcset') {
          element.removeAttribute(name)
        }
      }
    }
    return copy.outerHTML.replace(/\s+/g, ' ').replace(/> </g, '><').trim()
  })
  const text = parts.join('\n')
  return { text: text.slice(0, limit), matched: roots.length, truncated: text.length > limit }
}
