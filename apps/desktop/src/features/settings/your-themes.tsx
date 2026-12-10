import { Fragment } from 'react'
import { useMutation } from '@tanstack/react-query'
import { BUILT_IN_THEMES, STOCK_THEME, type Theme } from '@etlo/theme'
import { EllipsisIcon, PencilIcon, PlusIcon, ShareIcon, Trash2Icon } from 'lucide-react'
import { CopyIcon, ErrorIcon, StyleIcon, WorkspaceIcon } from '~/components/icons'
import { ConfirmDeleteDialog } from '~/components/confirm-delete-dialog'
import { ThemePreview } from '~/components/theme-preview'
import { Button } from '~/components/ui/button'
import { CodeBlock, CodeBlockContent } from '~/components/ui/code-block'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '~/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { Input } from '~/components/ui/input'
import { toast } from '~/components/ui/toast'
import { SettingsGroup, SettingsRow } from '~/features/settings/settings-row'
import { exportToast } from '~/features/settings/theme-export'
import { importPrompt } from '~/features/settings/theme-import'
import { canRenameTheme, createThemeNameField } from '~/features/settings/theme-name-store'
import {
  INITIAL_THEMES_DIALOG_EXIT,
  shownChosenDialog,
  shownFailureDialog,
  themesDialogExitReducer,
  type Failure,
  type ThemesDialogExitEvent,
  type ThemesDialogExitState,
} from '~/features/settings/themes-dialog-reducer'
import { useOpenThemeEditor } from '~/features/theme-editor/theme-editor'
import type { DesktopBridge, ImportChoice, ThemeImport } from '~/lib/desktop'
import { useEffectStore, useLocalStore, useStore } from '~/lib/effect-store'
import { reportError } from '~/lib/errors'
import {
  STOCK_DARK_NAME,
  unreadableInUse,
  type ThemesState,
  type UnreadableTheme,
} from '~shared/theme-choices'
import { Alert, AlertDescription } from '~/components/ui/alert'

type ThemesBridge = DesktopBridge['themes']

function useThemeActions(bridge: ThemesBridge) {
  const duplicate = useMutation({
    mutationFn: (id: string) => bridge.duplicate(id),
    onError: (error) => reportError(error, 'duplicate the theme'),
  })
  const rename = useMutation({
    mutationFn: ({ theme, name }: { theme: Theme; name: string }) => bridge.save({ ...theme, name }),
    onError: (error) => reportError(error, 'rename the theme'),
  })
  const remove = useMutation({
    mutationFn: (folder: string) => bridge.delete(folder),
    onError: (error) => reportError(error, 'delete the theme'),
  })
  const openFolder = useMutation({
    mutationFn: (folder: string) => bridge.openFolder(folder),
    onError: (error) => reportError(error, "open the theme's folder"),
  })
  const exportTheme = useMutation({
    mutationFn: (theme: Theme) => bridge.export(theme.id),
    onSuccess: (written, theme) => {
      const shown = exportToast({ written, name: theme.name })
      if (shown) toast(shown)
    },
  })
  const chooseImport = useMutation({ mutationFn: () => bridge.chooseImport() })
  const addImport = useMutation({
    mutationFn: ({ file, choice }: { file: string; choice: ImportChoice }) => bridge.import(file, choice),
    onSuccess: (theme) => toast({ title: `Added ${theme.name} to your themes`, type: 'success' }),
  })
  return { duplicate, rename, remove, openFolder, exportTheme, chooseImport, addImport }
}

type ThemeActions = ReturnType<typeof useThemeActions>

function RenameDialog({
  open,
  theme,
  onClose,
  onExited,
  onRename,
}: {
  open: boolean
  theme: Theme
  onClose: () => void
  onExited: () => void
  onRename: (name: string) => void
}) {
  const field = useLocalStore(() => createThemeNameField(theme.name))
  const name = useStore(field)
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      onOpenChangeComplete={(next) => !next && onExited()}
    >
      <DialogContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (!open) return
            field.submit(onRename)
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename {theme.name}</DialogTitle>
            <DialogDescription>Its folder keeps its name, {theme.id}.</DialogDescription>
          </DialogHeader>
          <Input
            aria-label="Name"
            value={name}
            maxLength={80}
            autoFocus
            onChange={(event) => field.edit(event.target.value)}
          />
          <DialogFooter>
            <DialogClose render={<Button variant="outline">Cancel</Button>} />
            <Button type="submit" disabled={!open || !canRenameTheme(name)}>
              Rename
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function DeleteDialog({
  open = true,
  name,
  onClose,
  onExited,
  onDelete,
}: {
  open?: boolean
  name: string
  onClose: () => void
  onExited?: () => void
  onDelete: () => void
}) {
  return (
    <ConfirmDeleteDialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={`Delete ${name}?`}
      description="Its folder is deleted with everything in it. Where it was picked, the app is drawn in the stock look."
      action="Delete theme"
      pending={false}
      disabled={!open}
      onConfirm={() => open && onDelete()}
      onExited={onExited}
    />
  )
}

function ImportDialog({
  open,
  offer,
  onClose,
  onExited,
  onImport,
}: {
  open: boolean
  offer: ThemeImport
  onClose: () => void
  onExited: () => void
  onImport: (choice: ImportChoice) => void
}) {
  const { theme } = offer
  const { note, buttons, css } = importPrompt(offer)
  const variants = (['light', 'dark'] as const).filter((appearance) => theme[appearance])
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      onOpenChangeComplete={(next) => !next && onExited()}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Import {theme.name}</DialogTitle>
          <DialogDescription>{note}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-2 gap-4">
          {variants.map((appearance) => (
            <div key={appearance} className="flex flex-col gap-1.5">
              <ThemePreview theme={theme} appearance={appearance} className="aspect-[8/5] w-full" />
              <span className="text-muted-foreground px-0.5 text-xs capitalize">{appearance}</span>
            </div>
          ))}
        </div>
        {css && (
          <div className="flex flex-col gap-2">
            <p className="text-warning-foreground text-xs">{css.note}</p>
            <CodeBlock size="sm">
              <CodeBlockContent wrap aria-label={`${theme.name}’s CSS`} className="max-h-48">
                {css.text}
              </CodeBlockContent>
            </CodeBlock>
          </div>
        )}
        <DialogFooter>
          <DialogClose render={<Button variant="outline">Cancel</Button>} />
          {buttons.map(({ label, choice, primary }) => (
            <Button
              key={label}
              variant={primary ? 'default' : 'outline'}
              disabled={!open}
              onClick={() => open && onImport(choice)}
            >
              {label}
            </Button>
          ))}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function FailureDialog({
  open,
  failure,
  onClose,
  onExited,
}: {
  open: boolean
  failure: Failure
  onClose: () => void
  onExited: () => void
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      onOpenChangeComplete={(next) => !next && onExited()}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{failure.title}</DialogTitle>
          <DialogDescription className="break-words">{failure.message}</DialogDescription>
        </DialogHeader>
        <DialogFooter showCloseButton />
      </DialogContent>
    </Dialog>
  )
}

interface MenuAction {
  label: string
  icon: typeof CopyIcon
  onSelect: () => void
  destructive: boolean
}

const editAction = (onSelect: () => void): MenuAction => ({
  label: 'Edit',
  icon: StyleIcon,
  onSelect,
  destructive: false,
})
const duplicateAction = (onSelect: () => void): MenuAction => ({
  label: 'Duplicate',
  icon: CopyIcon,
  onSelect,
  destructive: false,
})
const openAction = (onSelect: () => void): MenuAction => ({
  label: 'Open folder',
  icon: WorkspaceIcon,
  onSelect,
  destructive: false,
})
const deleteAction = (onSelect: () => void): MenuAction => ({
  label: 'Delete…',
  icon: Trash2Icon,
  onSelect,
  destructive: true,
})

function ThemeMenu({ name, items }: { name: string; items: MenuAction[] }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon" aria-label={`More actions for ${name}`} tooltip="More actions">
            <EllipsisIcon />
          </Button>
        }
      />
      <DropdownMenuContent align="end" className="w-max">
        {items.map(({ label, icon: Icon, onSelect, destructive }) => (
          <Fragment key={label}>
            {destructive && <DropdownMenuSeparator />}
            <DropdownMenuItem variant={destructive ? 'destructive' : 'default'} onClick={onSelect}>
              <Icon />
              {label}
            </DropdownMenuItem>
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function Problems({ theme }: { theme: UnreadableTheme }) {
  return (
    <span className="text-destructive-foreground flex flex-col gap-0.5">
      {theme.problems.map((problem) => (
        <span key={problem.message}>{problem.message}</span>
      ))}
    </span>
  )
}

function UnreadableNotice({ kept }: { kept: ThemesState }) {
  const inUse = unreadableInUse(kept)
  const [first] = inUse
  if (!first) return null
  const where = inUse.length === 2 ? 'light and dark' : first.appearance
  return (
    <Alert variant="destructive">
      <ErrorIcon />
      <AlertDescription>
        Your {where} theme, “{first.theme.folder}”, can't be read, so the app is drawn in the stock look. Fix
        its file below, or pick another theme.
      </AlertDescription>
    </Alert>
  )
}

interface YourThemesProps {
  bridge: ThemesBridge
  kept: ThemesState
  onEditorOpened: () => void
}

function ChosenThemeDialog({
  state,
  actions,
  dispatch,
  failed,
}: {
  state: ThemesDialogExitState
  actions: ThemeActions
  dispatch: (event: ThemesDialogExitEvent) => void
  failed: (title: string) => (error: Error) => void
}) {
  const shown = shownChosenDialog(state)
  if (!shown) return null
  const { dialog, open, session } = shown
  const closed = () => dispatch({ type: 'dialog-closed' })
  const exited = () => dispatch({ type: 'chosen-exited' })
  switch (dialog.kind) {
    case 'rename':
      return (
        <RenameDialog
          key={`${dialog.theme.id}:${session}`}
          open={open}
          theme={dialog.theme}
          onClose={closed}
          onExited={exited}
          onRename={(name) => {
            actions.rename.mutate({ theme: dialog.theme, name })
            dispatch({ type: 'rename-submitted' })
          }}
        />
      )
    case 'import':
      return (
        <ImportDialog
          open={open}
          offer={dialog.offer}
          onClose={closed}
          onExited={exited}
          onImport={(choice) => {
            actions.addImport.mutate(
              { file: dialog.offer.file, choice },
              { onError: failed(`Couldn't import ${dialog.offer.theme.name}`) },
            )
            dispatch({ type: 'import-confirmed' })
          }}
        />
      )
    case 'delete':
      return (
        <DeleteDialog
          open={open}
          name={dialog.name}
          onClose={closed}
          onExited={exited}
          onDelete={() => {
            actions.remove.mutate(dialog.folder)
            dispatch({ type: 'delete-confirmed' })
          }}
        />
      )
  }
}

function YourThemesDialogs({
  state,
  actions,
  dispatch,
  failed,
}: {
  state: ThemesDialogExitState
  actions: ThemeActions
  dispatch: (event: ThemesDialogExitEvent) => void
  failed: (title: string) => (error: Error) => void
}) {
  const shownFailure = shownFailureDialog(state)
  return (
    <>
      <ChosenThemeDialog state={state} actions={actions} dispatch={dispatch} failed={failed} />
      {shownFailure && (
        <FailureDialog
          open={shownFailure.open}
          failure={shownFailure.failure}
          onClose={() => dispatch({ type: 'failure-dismissed' })}
          onExited={() => dispatch({ type: 'failure-exited' })}
        />
      )}
    </>
  )
}

export function YourThemes({ bridge, kept, onEditorOpened }: YourThemesProps) {
  const actions: ThemeActions = useThemeActions(bridge)
  const editor = useOpenThemeEditor()
  const edit = (theme: Theme) => {
    editor.edit(theme)
    onEditorOpened()
  }
  const store = useEffectStore(themesDialogExitReducer, () => INITIAL_THEMES_DIALOG_EXIT, {})
  const { dispatch } = store
  const failed = (title: string) => (error: Error) =>
    dispatch({ type: 'action-failed', failure: { title, message: error.message } })
  const dialogState = useStore(store)
  return (
    <>
      <UnreadableNotice kept={kept} />
      <SettingsGroup
        title="Themes"
        note="Each theme is a folder whose theme.json reloads on save. Export or import themes as files."
        action={
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                actions.chooseImport.mutate(undefined, {
                  onSuccess: (offer) => dispatch({ type: 'import-picker-answered', offer }),
                  onError: failed("Couldn't import the theme"),
                })
              }
            >
              Import…
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                editor.create()
                onEditorOpened()
              }}
            >
              <PlusIcon data-icon="inline-start" />
              New theme
            </Button>
          </div>
        }
      >
        {BUILT_IN_THEMES.map((theme) => {
          const title = theme.id === STOCK_THEME.id ? `${theme.name} / ${STOCK_DARK_NAME}` : theme.name
          return (
            <SettingsRow key={theme.id} title={title} description="Built in. Editing saves a copy.">
              <ThemeMenu
                name={title}
                items={[
                  editAction(() => edit(theme)),
                  duplicateAction(() => actions.duplicate.mutate(theme.id)),
                ]}
              />
            </SettingsRow>
          )
        })}
        {kept.themes.map((theme) => (
          <SettingsRow key={theme.id} title={theme.name} description={theme.id}>
            <ThemeMenu
              name={theme.name}
              items={[
                editAction(() => edit(theme)),
                duplicateAction(() => actions.duplicate.mutate(theme.id)),
                {
                  label: 'Rename…',
                  icon: PencilIcon,
                  onSelect: () => dispatch({ type: 'rename-chosen', theme }),
                  destructive: false,
                },
                openAction(() => actions.openFolder.mutate(theme.id)),
                {
                  label: 'Export…',
                  icon: ShareIcon,
                  onSelect: () =>
                    actions.exportTheme.mutate(theme, { onError: failed(`Couldn't export ${theme.name}`) }),
                  destructive: false,
                },
                deleteAction(() => dispatch({ type: 'delete-chosen', folder: theme.id, name: theme.name })),
              ]}
            />
          </SettingsRow>
        ))}
        {kept.unreadable.map((theme) => (
          <SettingsRow key={theme.folder} title={theme.folder} description={<Problems theme={theme} />}>
            <ThemeMenu
              name={theme.folder}
              items={[
                openAction(() => actions.openFolder.mutate(theme.folder)),
                deleteAction(() =>
                  dispatch({ type: 'delete-chosen', folder: theme.folder, name: theme.folder }),
                ),
              ]}
            />
          </SettingsRow>
        ))}
      </SettingsGroup>
      <YourThemesDialogs state={dialogState} actions={actions} dispatch={dispatch} failed={failed} />
    </>
  )
}
