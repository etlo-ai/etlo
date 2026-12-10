import type { FocusEvent, FormEvent, KeyboardEvent, MouseEvent, ReactNode } from 'react'
import { useEditorState, type Editor, type EditorEvents } from '@tiptap/react'
import { BubbleMenu } from '@tiptap/react/menus'
import { PluginKey } from '@tiptap/pm/state'
import {
  BoldIcon,
  CodeIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  ItalicIcon,
  LinkIcon,
  ListIcon,
  ListOrderedIcon,
  PilcrowIcon,
  StrikethroughIcon,
} from 'lucide-react'
import { LiveValueIcon } from '~/components/icons'
import { Shortcut } from '~/components/shortcut'
import { Button } from '~/components/ui/button'
import { Input } from '~/components/ui/input'
import { Separator } from '~/components/ui/separator'
import { POPUP_SURFACE } from '~/components/ui/surface'
import { Toggle } from '~/components/ui/toggle'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import {
  createLinkUrlStore,
  formatLinkHref,
  linkFieldOpen,
  linkFieldReducer,
  startLinkField,
} from '~/features/dashboard/text/link-field-reducer'
import { askLiveValuePicker } from '~/features/dashboard/text/live-value-insert'
import { TOOLBAR } from '~/features/dashboard/text/live-value-context'
import { LINK_SHORTCUT } from '~/features/dashboard/text/text-editor'
import { useEffectStore, useLocalStore, useSelector, useStore } from '~/lib/effect-store'
import { cn } from '~/lib/cn'

const placement = { placement: 'top-start', offset: 8, flip: true, shift: { padding: 8 } } as const

// TipTap: BubbleMenu hides on a transaction carrying 'hide' under its pluginKey, which `hide` sends.
// ProseMirror: a plugin key is unique within one editor's state, so every block's toolbar can share this one.
const toolbarKey = new PluginKey('textToolbar')

interface TextToolbarProps {
  editor: Editor
  onLeave: () => void
}

export function TextToolbar({ editor, onLeave }: TextToolbarProps) {
  const link = useEffectStore(linkFieldReducer, startLinkField, {
    'watch-editor': (_state, _effect, dispatch) => {
      // TipTap: BubbleMenu skips the first blur after a mousedown on it, expecting the press to have taken focus, which
      // keepFocus prevents, so the menu would stay up after the text loses focus.
      function onBlur({ event }: EditorEvents['blur']) {
        if (editor.isDestroyed) return
        if (event.relatedTarget instanceof Element && event.relatedTarget.closest(TOOLBAR)) return
        hide(editor)
      }
      function onTransaction({ transaction }: EditorEvents['transaction']) {
        if (transaction.getMeta(LINK_SHORTCUT)) {
          dispatch({ type: 'link-shortcut-pressed', linked: editor.isActive('link') })
        }
      }
      editor.on('blur', onBlur)
      editor.on('transaction', onTransaction)
      return () => {
        editor.off('blur', onBlur)
        editor.off('transaction', onTransaction)
      }
    },
    'take-off-link': () => {
      editor.chain().focus().extendMarkRange('link').unsetLink().run()
      return undefined
    },
  })
  const report = link.dispatch
  const linkOpen = useSelector(link, linkFieldOpen)
  const active = useEditorState({ editor, selector: ({ editor }) => activeFormats(editor) })

  function leave() {
    hide(editor)
    onLeave()
  }

  // TipTap: BubbleMenu shows by default only for a non-empty selection in an editable editor while the editor or the menu itself has focus.
  return (
    <BubbleMenu
      editor={editor}
      pluginKey={toolbarKey}
      options={{ ...placement, onHide: () => report({ type: 'toolbar-hidden' }) }}
      data-text-toolbar=""
      role="toolbar"
      aria-label="Text formatting"
      onMouseDown={keepFocus}
      className={cn(POPUP_SURFACE, 'z-(--z-popup) flex items-center gap-1 p-1')}
    >
      {linkOpen ? (
        <LinkField editor={editor} onDone={() => report({ type: 'field-done' })} onLeave={leave} />
      ) : (
        <>
          <FormatToggle
            label="Text"
            shortcut="Mod-Alt-0"
            pressed={active.paragraph}
            onPress={() => editor.chain().focus().setParagraph().run()}
          >
            <PilcrowIcon />
          </FormatToggle>
          <FormatToggle
            label="Heading 1"
            shortcut="Mod-Alt-1"
            pressed={active.h1}
            onPress={() => setHeading(editor, 1)}
          >
            <Heading1Icon />
          </FormatToggle>
          <FormatToggle
            label="Heading 2"
            shortcut="Mod-Alt-2"
            pressed={active.h2}
            onPress={() => setHeading(editor, 2)}
          >
            <Heading2Icon />
          </FormatToggle>
          <FormatToggle
            label="Heading 3"
            shortcut="Mod-Alt-3"
            pressed={active.h3}
            onPress={() => setHeading(editor, 3)}
          >
            <Heading3Icon />
          </FormatToggle>
          <Separator orientation="vertical" className="mx-0.5 h-4" />
          <FormatToggle
            label="Bold"
            shortcut="Mod-B"
            pressed={active.bold}
            onPress={() => editor.chain().focus().toggleBold().run()}
          >
            <BoldIcon />
          </FormatToggle>
          <FormatToggle
            label="Italic"
            shortcut="Mod-I"
            pressed={active.italic}
            onPress={() => editor.chain().focus().toggleItalic().run()}
          >
            <ItalicIcon />
          </FormatToggle>
          <FormatToggle
            label="Strikethrough"
            shortcut="Mod-Shift-S"
            pressed={active.strike}
            onPress={() => editor.chain().focus().toggleStrike().run()}
          >
            <StrikethroughIcon />
          </FormatToggle>
          <FormatToggle
            label="Inline code"
            shortcut="Mod-E"
            pressed={active.code}
            onPress={() => editor.chain().focus().toggleCode().run()}
          >
            <CodeIcon />
          </FormatToggle>
          <FormatToggle
            label={active.link ? 'Remove link' : 'Link'}
            shortcut="Mod-K"
            pressed={active.link}
            onPress={() => report({ type: 'link-pressed', linked: editor.isActive('link') })}
          >
            <LinkIcon />
          </FormatToggle>
          <Separator orientation="vertical" className="mx-0.5 h-4" />
          <FormatToggle
            label="Bulleted list"
            shortcut="Mod-Shift-8"
            pressed={active.bulletList}
            onPress={() => editor.chain().focus().toggleBulletList().run()}
          >
            <ListIcon />
          </FormatToggle>
          <FormatToggle
            label="Numbered list"
            shortcut="Mod-Shift-7"
            pressed={active.orderedList}
            onPress={() => editor.chain().focus().toggleOrderedList().run()}
          >
            <ListOrderedIcon />
          </FormatToggle>
          <Separator orientation="vertical" className="mx-0.5 h-4" />
          <FormatToggle label="Insert value" pressed={null} onPress={() => insertValue(editor)}>
            <LiveValueIcon />
          </FormatToggle>
        </>
      )}
    </BubbleMenu>
  )
}

const hide = (editor: Editor) => editor.view.dispatch(editor.state.tr.setMeta(toolbarKey, 'hide'))

function insertValue(editor: Editor) {
  hide(editor)
  askLiveValuePicker(editor, 'toolbar')
}

function keepFocus(event: MouseEvent) {
  if (!(event.target instanceof HTMLInputElement)) event.preventDefault()
}

function activeFormats(editor: Editor) {
  return {
    paragraph: editor.isActive('paragraph') && !editor.isActive('listItem') && !editor.isActive('taskItem'),
    h1: editor.isActive('heading', { level: 1 }),
    h2: editor.isActive('heading', { level: 2 }),
    h3: editor.isActive('heading', { level: 3 }),
    bold: editor.isActive('bold'),
    italic: editor.isActive('italic'),
    strike: editor.isActive('strike'),
    code: editor.isActive('code'),
    link: editor.isActive('link'),
    bulletList: editor.isActive('bulletList'),
    orderedList: editor.isActive('orderedList'),
  }
}

function setHeading(editor: Editor, level: 1 | 2 | 3) {
  editor.chain().focus().setHeading({ level }).run()
}

interface FormatToggleProps {
  label: string
  shortcut?: string
  pressed: boolean | null
  onPress: () => void
  children: ReactNode
}

function FormatToggle({ label, shortcut, pressed, onPress, children }: FormatToggleProps) {
  const tip = (
    <>
      {label}
      {shortcut && <Shortcut keys={shortcut} />}
    </>
  )
  if (pressed === null) {
    return (
      <Button variant="ghost" size="icon" aria-label={label} tooltip={tip} onClick={onPress}>
        {children}
      </Button>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Toggle aria-label={label} pressed={pressed} onPressedChange={onPress} className="px-0">
            {children}
          </Toggle>
        }
      />
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
}

interface LinkFieldProps {
  editor: Editor
  onDone: () => void
  onLeave: () => void
}

function LinkField({ editor, onDone, onLeave }: LinkFieldProps) {
  const urlStore = useLocalStore(createLinkUrlStore)
  const url = useStore(urlStore)

  function submit(event: FormEvent) {
    event.preventDefault()
    const absolute = formatLinkHref(url)
    onDone()
    if (absolute === null) {
      editor.commands.focus()
      return
    }
    editor.chain().focus().extendMarkRange('link').setLink({ href: absolute }).run()
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return
    event.preventDefault()
    onDone()
    editor.commands.focus()
  }

  function onBlur(event: FocusEvent) {
    const next = event.relatedTarget
    const inText = next instanceof Node && editor.view.dom.contains(next)
    const inToolbar = next instanceof Element && next.closest(TOOLBAR) !== null
    if (inText || inToolbar) return
    onDone()
    onLeave()
  }

  return (
    <form onSubmit={submit} className="flex items-center gap-1">
      <Input
        autoFocus
        aria-label="Link URL"
        placeholder="Paste or type a link"
        value={url}
        onChange={(event) => urlStore.edit(event.target.value)}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
        className="w-56"
      />
      <Button type="submit">Link</Button>
    </form>
  )
}
