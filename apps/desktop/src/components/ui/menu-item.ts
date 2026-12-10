export const MENU_ITEM =
  "relative flex min-h-7 cursor-default items-center gap-2 rounded-sm px-2 py-1 text-ui outline-hidden select-none data-inset:before:w-3.5 data-inset:before:shrink-0 data-inset:before:content-[''] data-highlighted:bg-accent data-highlighted:text-accent-foreground data-[variant=destructive]:text-destructive-foreground data-[variant=destructive]:data-highlighted:bg-destructive/10 data-[variant=destructive]:data-highlighted:text-destructive-foreground dark:data-[variant=destructive]:data-highlighted:bg-destructive/20 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 group-data-[size=lg]/menu:min-h-9 group-data-[size=lg]/menu:gap-3 group-data-[size=lg]/menu:rounded-md group-data-[size=lg]/menu:px-3 group-data-[size=lg]/menu:[&_svg:not([class*='size-'])]:size-4 not-data-[variant=destructive]:[&_svg:not([class*='text-'])]:text-muted-foreground not-data-[variant=destructive]:data-highlighted:[&_svg:not([class*='text-'])]:text-accent-foreground data-[variant=destructive]:[&_svg]:text-destructive-foreground"

export const MENU_ITEM_CHECKABLE = 'pr-8'

export const MENU_ITEM_INDICATOR = 'pointer-events-none absolute right-2 flex items-center justify-center'

export const MENU_LABEL =
  "px-2 py-1.5 text-xs text-muted-foreground group-data-[size=lg]/menu:px-3 data-inset:flex data-inset:gap-2 data-inset:before:w-3.5 data-inset:before:shrink-0 data-inset:before:content-['']"

export const MENU_SEPARATOR =
  'pointer-events-none -mx-1 my-1 h-px bg-divider group-data-[size=lg]/menu:-mx-1.5 group-data-[size=lg]/menu:my-1.5'

export const MENU_SHORTCUT = 'ml-auto text-2xs text-muted-foreground'

export type MenuSize = 'default' | 'lg'

export const MENU_SIZE: Record<MenuSize, string> = {
  default: 'p-1',
  lg: 'rounded-xl p-1.5',
}
