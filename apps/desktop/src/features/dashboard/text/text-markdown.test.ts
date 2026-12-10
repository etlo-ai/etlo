import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import type { Editor as EditorType } from '@tiptap/core'

GlobalRegistrator.register()
const { Editor } = await import('@tiptap/core')
const { docToMarkdown, markdownExtensions, markdownToDoc, textCommit } =
  await import('~/features/dashboard/text/text-markdown')
const { insertLiveValue, LiveValueBraces, liveValuePickerAsked, textBeforeCursor } =
  await import('~/features/dashboard/text/live-value-insert')
const { liveValueClipboard } = await import('~/features/dashboard/text/live-value-clipboard')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const editors: EditorType[] = []
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy()
})

function load(markdown: string) {
  const editor = new Editor({ extensions: markdownExtensions, content: markdownToDoc(markdown) })
  editors.push(editor)
  return editor
}

const roundTrip = (markdown: string) => docToMarkdown(load(markdown).getJSON())

describe('a live value in the text editor', () => {
  test.each([
    ['a sentence', 'Revenue is {{revenue_kpi.value}} today.'],
    ['a heading', '## Revenue {{revenue_kpi.value}}'],
    ['bold text', 'A **bold {{revenue_kpi.value}}** word.'],
    ['italic text', 'An *italic {{a.b}} word* here.'],
    ['a list item', '- {{by_region.region: first}} leads\n- then the rest'],
    ["a link's text", 'See [the {{revenue_kpi.value}} total](https://example.com).'],
    ['a table cell', '| region | lead |\n| --- | --- |\n| {{by_region.region: first}} | **{{x.y}}** |'],
    ['a malformed one', 'Typed {{revenue kpi}} by hand'],
  ])('in %s is written back as it was read', (_place, markdown) => {
    const written = roundTrip(markdown)
    expect(written).toBe(docToMarkdown(markdownToDoc(markdown)))
    for (const reference of markdown.match(/\{\{[^{}]*\}\}/g) ?? []) expect(written).toContain(reference)
  })

  test('is one node of the editor, not text', () => {
    const editor = load('Revenue is {{revenue_kpi.value}}')
    expect(editor.getText()).not.toContain('{{')
    let nodes = 0
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'liveValue') nodes++
    })
    expect(nodes).toBe(1)
  })

  test('keeps the bold of the text around it', () => {
    expect(roundTrip('A **bold {{revenue_kpi.value}}** word.')).toBe('A **bold {{revenue_kpi.value}}** word.')
    expect(roundTrip('See [{{a.b}}](https://example.com).')).toBe('See [{{a.b}}](https://example.com).')
  })

  test('escaped braces stay escaped, and braces in code stay code', () => {
    expect(roundTrip('Write \\{\\{region}} for a filter')).toBe('Write \\{\\{region}} for a filter')
    expect(roundTrip('The SQL holds `{{period: closed_at}}`')).toBe('The SQL holds `{{period: closed_at}}`')
    expect(roundTrip('```sql\nwhere {{period: day}}\n```')).toBe('```sql\nwhere {{period: day}}\n```')
  })

  test('braces typed into the text are written escaped, so they come back as text', () => {
    const editor = load('Total')
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, ' {{revenue.value}}')
    const written = docToMarkdown(editor.getJSON())
    expect(written).toBe('Total \\{\\{revenue.value}}')
    expect(load(written).getText()).toBe('Total {{revenue.value}}')
  })
})

describe('a commit', () => {
  test('that changed nothing saves nothing', () => {
    for (const markdown of [
      'Revenue is {{revenue_kpi.value}}, led by **{{by_region.region: first}}**.',
      '* a starred bullet {{a.b}}\n* another',
      '| a | b |\n|---|---|\n| {{a.b}} | 1 |',
    ]) {
      expect(textCommit(markdown, load(markdown).getJSON())).toEqual({ kind: 'unchanged' })
    }
  })

  test('of an edit saves the references as written, never their values', () => {
    const markdown = 'Revenue is {{revenue_kpi.value}}, led by {{by_region.region: first}}.'
    const editor = load(markdown)
    editor.commands.insertContentAt(1, 'So: ')
    expect(textCommit(markdown, editor.getJSON())).toEqual({
      kind: 'save',
      markdown: 'So: Revenue is {{revenue_kpi.value}}, led by {{by_region.region: first}}.',
    })
  })

  test('of an emptied text saves nothing', () => {
    const editor = load('Gone {{a.b}}')
    editor.commands.clearContent()
    expect(textCommit('Gone {{a.b}}', editor.getJSON())).toEqual({ kind: 'empty' })
  })

  test('of a text without live values saves as before', () => {
    const editor = load('## Revenue\n\nClosed-won revenue over time.')
    expect(docToMarkdown(editor.getJSON())).toBe('## Revenue\n\nClosed-won revenue over time.')
  })
})

describe('inserting a live value', () => {
  function typing(markdown: string) {
    const editor = new Editor({
      extensions: [...markdownExtensions, LiveValueBraces],
      content: markdownToDoc(markdown),
    })
    editors.push(editor)
    editor.commands.focus('end')
    const asked: string[] = []
    editor.on('transaction', ({ transaction }) => {
      const by = liveValuePickerAsked(transaction)
      if (by !== null) asked.push(by)
    })
    function type(text: string) {
      for (const char of text) {
        const { view } = editor
        const { from, to } = view.state.selection
        const handled = view.someProp('handleTextInput', (handle) =>
          handle(view, from, to, char, () => view.state.tr.insertText(char, from, to)),
        )
        if (!handled) view.dispatch(view.state.tr.insertText(char, from, to))
      }
    }
    return { editor, asked, type }
  }

  test('typing {{ asks for the picker and keeps the braces typed', () => {
    const { editor, asked, type } = typing('Revenue is')
    type(' {{')
    expect(asked).toEqual(['braces'])
    expect(editor.getText()).toBe('Revenue is {{')
  })

  test('one brace, or {{ in code, asks for nothing', () => {
    const { asked, type } = typing('Revenue is')
    type(' {x}')
    expect(asked).toEqual([])
    const code = typing('The SQL holds `where`')
    code.editor.commands.focus(code.editor.state.doc.content.size - 2)
    code.type(' {{')
    expect(code.asked).toEqual([])
  })

  test('a value picked after {{ takes their place, and is part of the commit with the typing around it', () => {
    const loaded = 'Revenue is'
    const { editor, type } = typing(loaded)
    type(' {{')
    expect(textBeforeCursor(editor.state)).toBe('{{')
    insertLiveValue(editor, 'braces', '{{revenue.change}}')
    type(' vs ')
    insertLiveValue(editor, 'toolbar', '{{revenue.comparison}}')
    expect(textCommit(loaded, editor.getJSON())).toEqual({
      kind: 'save',
      markdown: 'Revenue is {{revenue.change}} vs {{revenue.comparison}}',
    })
  })

  test('from the toolbar, a picked value takes the place of the selected text', () => {
    const { editor } = typing('Revenue is 12% today')
    editor.commands.setTextSelection({ from: 12, to: 15 })
    insertLiveValue(editor, 'toolbar', '{{revenue.change}}')
    expect(docToMarkdown(editor.getJSON())).toBe('Revenue is {{revenue.change}} today')
  })

  test('undo takes an inserted value back', () => {
    const loaded = 'Revenue is'
    const { editor } = typing(loaded)
    insertLiveValue(editor, 'toolbar', '{{revenue.value}}')
    expect(textCommit(loaded, editor.getJSON()).kind).toBe('save')
    editor.commands.undo()
    expect(textCommit(loaded, editor.getJSON())).toEqual({ kind: 'unchanged' })
  })
})

describe('copying a sentence', () => {
  const SHOWN: Record<string, string> = { '{{revenue.value}}': '$48,213', '{{revenue.change}}': '+14.8%' }

  function copied(markdown: string) {
    const editor = load(markdown)
    const { clipboardTextSerializer, clipboardSerializer } = liveValueClipboard(
      editor.schema,
      (source) => SHOWN[source] ?? '—',
    )
    const { doc } = editor.state
    const slice = doc.slice(0, doc.content.size)
    const holder = document.createElement('div')
    holder.append(clipboardSerializer.serializeFragment(slice.content))
    return { editor, text: clipboardTextSerializer(slice), html: holder.innerHTML }
  }

  test('copies the values as shown, as plain text', () => {
    const { text } = copied(
      'Revenue is {{revenue.value}} today, **{{revenue.change}}** on Sep.\n\nNext {{gone.value}}',
    )
    expect(text).toBe('Revenue is $48,213 today, +14.8% on Sep.\n\nNext —')
  })

  test('copies the values as shown in the HTML a message pastes', () => {
    const { html } = copied('Revenue is {{revenue.value}} today')
    expect(html).toContain('>$48,213</span>')
    expect(html).not.toContain('>{{revenue.value}}<')
  })

  test('pasted back into a text block, the HTML gives the live value again', () => {
    const { html } = copied('Revenue is {{revenue.value}} today')
    const target = load('Pasted:')
    target.commands.focus('end')
    target.view.pasteHTML(html)
    expect(docToMarkdown(target.getJSON())).toBe('Pasted:Revenue is {{revenue.value}} today')
  })
})
