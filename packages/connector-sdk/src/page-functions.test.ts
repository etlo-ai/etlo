import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import type { SelectorExtraction } from './connector.ts'
import { extractFrom } from './page-extraction.ts'
import { clickTargetIn, pageTextOf } from './page-inspection.ts'

const PAGE_URL = 'https://shop.example.com/catalog'

const PAGE_GLOBALS = { URL }

function alone<Fn extends (...args: never[]) => unknown>(fn: Fn): Fn {
  return runInNewContext(`(${fn.toString()})`, { ...PAGE_GLOBALS }) as Fn
}

const COMPOUND = /^([a-z0-9]+|\*)?((?:\[[^\]]+\]|#[\w-]+|\.[\w-]+)*)$/
const PART = /\[([\w-]+)(?:(\*?=)([^\]]*))?\]|#([\w-]+)|\.([\w-]+)/g

class Element {
  parent: Element | null = null
  readonly children: (Element | string)[]

  constructor(
    private readonly tag: string,
    private readonly attrs: Record<string, string>,
    children: (Element | string)[],
  ) {
    this.children = children
    for (const child of children) if (child instanceof Element) child.parent = this
  }

  get tagName() {
    return this.tag.toUpperCase()
  }

  get textContent(): string {
    return this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join('')
  }

  get attributes() {
    return Object.keys(this.attrs).map((name) => ({ name }))
  }

  get outerHTML(): string {
    const attrs = Object.entries(this.attrs)
      .map(([name, value]) => ` ${name}="${value}"`)
      .join('')
    const inner = this.children.map((child) => (typeof child === 'string' ? child : child.outerHTML)).join('')
    return `<${this.tag}${attrs}>${inner}</${this.tag}>`
  }

  getAttribute(name: string) {
    return Object.hasOwn(this.attrs, name) ? this.attrs[name]! : null
  }

  removeAttribute(name: string) {
    delete this.attrs[name]
  }

  querySelectorAll(selector: string): Element[] {
    return this.descendants().filter((element) => element.matches(selector))
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null
  }

  closest(selector: string): Element | null {
    if (this.matches(selector)) return this
    return this.parent?.closest(selector) ?? null
  }

  cloneNode(): Element {
    const children = this.children.map((child) => (typeof child === 'string' ? child : child.cloneNode()))
    return new Element(this.tag, { ...this.attrs }, children)
  }

  remove() {
    if (!this.parent) return
    this.parent.children.splice(this.parent.children.indexOf(this), 1)
    this.parent = null
  }

  private descendants(): Element[] {
    return this.children.flatMap((child) =>
      typeof child === 'string' ? [] : [child, ...child.descendants()],
    )
  }

  private matches(selector: string) {
    return selector.split(',').some((part) => this.matchesCompound(part.trim()))
  }

  private matchesCompound(compound: string) {
    const parsed = COMPOUND.exec(compound)
    if (!parsed) throw new Error(`the test's DOM can't match ${compound}`)
    const [, tag, rest = ''] = parsed
    if (tag && tag !== '*' && tag !== this.tag) return false
    return [...rest.matchAll(PART)].every(([, attr, op, value = '', id, className]) => {
      if (id) return this.attrs.id === id
      if (className) return (this.attrs.class ?? '').split(' ').includes(className)
      const actual = this.getAttribute(attr!)
      if (actual === null) return false
      if (op === '=') return actual === value
      if (op === '*=') return actual.includes(value)
      return true
    })
  }
}

const h = (tag: string, attrs: Record<string, string> = {}, ...children: (Element | string)[]) =>
  new Element(tag, attrs, children)

function documentOf(body: Element | null) {
  const html = h('html', {}, ...(body ? [body] : [h('main', {}, 'No body')]))
  return {
    body,
    documentElement: html,
    querySelector: (selector: string) => html.querySelector(selector),
    querySelectorAll: (selector: string) => html.querySelectorAll(selector),
  }
}

const catalog = () =>
  documentOf(
    h(
      'body',
      {},
      h('script', {}, 'track()'),
      h('style', {}, 'li { color: red }'),
      h(
        'ul',
        { class: 'items', onclick: 'track()', style: 'margin: 0' },
        h('li', { class: 'item' }, h('h2', {}, '  Red\n  chair '), h('a', { href: '/chairs/red' }, 'More')),
        h('li', { class: 'item' }, h('h2', {}, 'Blue chair'), h('em', {}, 'Sold out')),
      ),
      h('a', { id: 'docs', href: '/docs?page=2' }, 'Docs'),
      h('a', { id: 'script-link', href: 'javascript:void(0)' }, 'Run'),
      h('a', { rel: 'next', href: '?page=2' }, 'Next'),
      h('p', { id: 'plain' }, 'Plain text'),
      h('input', { id: 'query', type: 'text', value: 'chairs' }),
      h('input', { id: 'go', type: 'button', value: 'Go' }),
      h('div', { contenteditable: 'true' }, h('span', { id: 'editable' }, 'Notes')),
      h('form', {}, h('button', { id: 'submit' }, 'Next')),
      h('nav', { class: 'pager' }, h('button', { id: 'three' }, '3')),
      h('button', { id: 'more' }, 'Load more'),
      h('button', { id: 'delete', 'aria-label': 'Delete' }, '✕'),
      h('div', { role: 'button' }, h('span', { id: 'role-next' }, '›')),
    ),
  )

test('extractFrom answers the same rebuilt from its source alone, as the desktop host injects it', () => {
  const rebuilt = alone(extractFrom)
  const extractions: SelectorExtraction[] = [
    {
      waitMs: 0,
      items: 'li.item',
      fields: {
        name: { selector: 'h2' },
        link: { selector: 'a', attribute: 'href' },
        note: { selector: 'em' },
        whole: { selector: '' },
      },
      next: 'a[rel=next]',
    },
    { waitMs: 0, items: 'li', fields: { name: { selector: 'h2' } } },
  ]

  for (const extraction of extractions) {
    expect(rebuilt(catalog(), extraction, PAGE_URL)).toEqual(extractFrom(catalog(), extraction, PAGE_URL))
  }
  expect(rebuilt(catalog(), extractions[0]!, PAGE_URL)).toEqual({
    items: [
      { name: 'Red chair', link: '/chairs/red', note: null, whole: 'Red chair More' },
      { name: 'Blue chair', link: null, note: 'Sold out', whole: 'Blue chairSold out' },
    ],
    next: 'https://shop.example.com/catalog?page=2',
  })

  const tagged = documentOf(
    h(
      'body',
      {},
      h('script', { id: 'data', type: 'application/json' }, JSON.stringify({ rows: [{ id: 1 }, { id: 2 }] })),
      h('article', {}, h('span', { class: 'tag' }, 'rust'), h('span', { class: 'tag' }, 'db')),
      h('article', {}, h('span', { class: 'tag' }, 'sql')),
    ),
  )
  expect(
    rebuilt(
      tagged,
      { waitMs: 0, items: 'article', fields: { tags: { selector: 'span.tag', all: true } } },
      PAGE_URL,
    ),
  ).toEqual({
    items: [{ tags: ['rust', 'db'] }, { tags: ['sql'] }],
    next: null,
  })
  expect(rebuilt(tagged, { waitMs: 0, jsonScript: { selector: 'script#data' } }, PAGE_URL)).toEqual({
    items: [],
    json: { rows: [{ id: 1 }, { id: 2 }] },
    next: null,
  })
})

test('clickTargetIn answers the same rebuilt from its source alone, as the desktop host injects it', () => {
  const rebuilt = alone(clickTargetIn)
  const selectors = [
    '#missing',
    '#query',
    '#editable',
    '#script-link',
    '#docs',
    '#plain',
    '#submit',
    '#delete',
    '#go',
    '#three',
    '#more',
    '#role-next',
  ]

  const answers = selectors.map((selector) => rebuilt(catalog(), selector, PAGE_URL))

  expect(answers).toEqual(selectors.map((selector) => clickTargetIn(catalog(), selector, PAGE_URL)))
  expect(answers.map((answer) => Object.keys(answer)[0])).toEqual([
    'refused',
    'refused',
    'refused',
    'refused',
    'link',
    'refused',
    'refused',
    'refused',
    'refused',
    'control',
    'control',
    'control',
  ])
})

test('pageTextOf answers the same rebuilt from its source alone, as the desktop host injects it', () => {
  const rebuilt = alone(pageTextOf)
  const reads = [
    { document: catalog, selector: undefined, limit: 10_000 },
    { document: catalog, selector: 'li', limit: 10_000 },
    { document: catalog, selector: undefined, limit: 40 },
    { document: () => documentOf(null), selector: undefined, limit: 10_000 },
  ]

  for (const { document, selector, limit } of reads) {
    expect(rebuilt(document(), selector, limit)).toEqual(pageTextOf(document(), selector, limit))
  }
  const whole = rebuilt(catalog(), undefined, 10_000)
  expect(whole.text).not.toContain('track()')
  expect(whole.text).not.toContain('chairs"')
  expect(whole.text).toContain('<ul class="items">')
  expect(rebuilt(documentOf(null), undefined, 10_000).text).toBe('<html><main>No body</main></html>')
})

const DECLARED = /^(?:export\s+)?(?:async\s+)?(?:const|let|var|function\*?|class)\s+([\w$]+)/gm
const IMPORTED = /^import\s+(?!type\s)\{([^}]*)\}/gm

async function moduleNames(file: string) {
  const source = await Bun.file(`${import.meta.dir}/${file}`).text()
  const declared = [...source.matchAll(DECLARED)].map((match) => match[1]!)
  const imported = [...source.matchAll(IMPORTED)].flatMap((match) =>
    match[1]!
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== '' && !name.startsWith('type '))
      .map((name) => name.split(/\s+as\s+/).at(-1)!),
  )
  return [...declared, ...imported]
}

test('a page function the desktop host injects by its source names nothing else of its module', async () => {
  const injected = [
    { file: 'page-extraction.ts', fn: extractFrom },
    { file: 'page-inspection.ts', fn: clickTargetIn },
    { file: 'page-inspection.ts', fn: pageTextOf },
  ]

  for (const { file, fn } of injected) {
    const names = (await moduleNames(file)).filter((name) => name !== fn.name)
    const named = names.filter((name) => new RegExp(`\\b${name}\\b`).test(fn.toString()))
    expect({ fn: fn.name, named }).toEqual({ fn: fn.name, named: [] })
  }
})
