import { SectionTitle } from '~/components/section'
import { ChevronDownIcon, SearchIcon, SparklesIcon, Trash2Icon } from 'lucide-react'
import { Bubble } from '~/components/ui/bubble'
import { Button } from '~/components/ui/button'
import { Calendar } from '~/components/ui/calendar'
import { ChartContainer } from '~/components/ui/chart'
import { CodeBlock, CodeBlockContent } from '~/components/ui/code-block'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '~/components/ui/combobox'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '~/components/ui/context-menu'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '~/components/ui/dialog'
import { DashboardIcon, InfoIcon } from '~/components/icons'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'
import { ItemButton, ItemGroup } from '~/components/ui/item'
import { Kbd } from '~/components/ui/kbd'
import { Message, MessageContent } from '~/components/ui/message'
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '~/components/ui/message-scroller'
import { Panel } from '~/components/ui/panel'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '~/components/ui/popover'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '~/components/ui/sheet'
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from '~/components/ui/sidebar'
import { SidebarPane } from '~/components/ui/sidebar-pane'
import { Skeleton } from '~/components/ui/skeleton'
import { Spinner } from '~/components/ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '~/components/ui/table'
import { toast } from '~/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { Trace, TraceIcon, TraceLine, TraceTitle } from '~/components/ui/trace'

const FONTS = ['Geist', 'Inter', 'IBM Plex Sans']

export function SpecimenOverlaysAndData() {
  return (
    <>
      <section className="flex flex-col gap-3">
        <SectionTitle>Overlays, Menus & Feedback</SectionTitle>
        <div className="flex flex-wrap items-center gap-2">
          <Dialog>
            <DialogTrigger render={<Button variant="outline" />}>Open Dialog</DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Dialog title</DialogTitle>
                <DialogDescription>Selectable description on the 13px UI scale.</DialogDescription>
              </DialogHeader>
            </DialogContent>
          </Dialog>
          <Sheet>
            <SheetTrigger render={<Button variant="outline" />}>Open Sheet</SheetTrigger>
            <SheetContent>
              <SheetHeader>
                <SheetTitle>Sheet title</SheetTitle>
                <SheetDescription>Side sheet with Electron no-drag.</SheetDescription>
              </SheetHeader>
            </SheetContent>
          </Sheet>
          <Popover>
            <PopoverTrigger render={<Button variant="outline" />}>Open Popover</PopoverTrigger>
            <PopoverContent>
              <PopoverTitle>Popover title</PopoverTitle>
              <p className="text-muted-foreground text-xs">Floating popover content.</p>
            </PopoverContent>
          </Popover>
          <Popover>
            <PopoverTrigger render={<Button variant="outline" />}>Picker Popover</PopoverTrigger>
            <PopoverContent variant="list" align="start" className="w-60">
              <InputGroup variant="flush" className="h-9 px-1">
                <InputGroupAddon>
                  <SearchIcon />
                </InputGroupAddon>
                <InputGroupInput aria-label="Search options" placeholder="Search…" />
              </InputGroup>
              <ItemGroup className="p-1">
                <ItemButton size="row" selected>
                  models.deals
                </ItemButton>
                <ItemButton size="row">models.monthly_revenue</ItemButton>
              </ItemGroup>
            </PopoverContent>
          </Popover>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="outline" />}>
              Menu
              <ChevronDownIcon data-icon="inline-end" />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Duplicate</DropdownMenuItem>
              <DropdownMenuItem variant="destructive">
                <Trash2Icon />
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <ContextMenu>
            <ContextMenuTrigger className="rounded-md border border-dashed px-3 py-1.5 text-xs">
              Right-click target
            </ContextMenuTrigger>
            <ContextMenuContent>
              <ContextMenuItem>Pin tab</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
          <Tooltip>
            <TooltipTrigger render={<Button variant="outline" />}>Hover tooltip</TooltipTrigger>
            <TooltipContent>
              Search <Kbd>⌘</Kbd>
              <Kbd>K</Kbd>
            </TooltipContent>
          </Tooltip>
          <Button
            variant="outline"
            onClick={() => toast('Saved changes', { description: 'Toast uses 13px text-ui.' })}
          >
            Show Toast
          </Button>
          <div className="w-44" data-specimen="combobox">
            <Combobox items={FONTS} defaultValue="Geist">
              <ComboboxInput placeholder="Font" aria-label="Font" />
              <ComboboxContent>
                <ComboboxList>
                  {FONTS.map((font) => (
                    <ComboboxItem key={font} value={font} checked={font === 'Geist'}>
                      {font}
                    </ComboboxItem>
                  ))}
                </ComboboxList>
              </ComboboxContent>
            </Combobox>
          </div>
        </div>
      </section>

      <section className="grid gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-3">
          <SectionTitle>Data, Code, Chat & States</SectionTitle>
          <Panel>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Model</TableHead>
                  <TableHead className="text-right">Rows</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow data-state="selected">
                  <TableCell className="font-mono">models.deals</TableCell>
                  <TableCell className="text-right font-mono tabular-nums">7,350</TableCell>
                </TableRow>
                <TableRow>
                  <TableCell className="font-mono">models.accounts</TableCell>
                  <TableCell className="text-right font-mono tabular-nums">1,204</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </Panel>
          <CodeBlock size="sm">
            <CodeBlockContent>SELECT region, count(*) FROM models.deals GROUP BY 1</CodeBlockContent>
          </CodeBlock>
          <div className="flex items-center gap-3">
            <Spinner />
            <Skeleton className="h-5 w-32" />
            <Collapsible>
              <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>
                Toggle details
              </CollapsibleTrigger>
              <CollapsibleContent className="text-muted-foreground pt-1 text-xs">
                Collapsible detail content.
              </CollapsibleContent>
            </Collapsible>
          </div>
          <Empty variant="bordered">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <SearchIcon />
              </EmptyMedia>
              <EmptyTitle>No sources yet</EmptyTitle>
              <EmptyDescription>Connect a source to start syncing tables.</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button>Add source</Button>
            </EmptyContent>
          </Empty>
          <div className="grid grid-cols-2 gap-3">
            <Empty size="sm" variant="bordered">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <SearchIcon />
                </EmptyMedia>
                <EmptyTitle>No matches</EmptyTitle>
                <EmptyDescription>Try a different filter.</EmptyDescription>
              </EmptyHeader>
            </Empty>
            <Empty size="sm" variant="dashed">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <SearchIcon />
                </EmptyMedia>
                <EmptyTitle>Drop a file</EmptyTitle>
                <EmptyDescription>CSV or Parquet.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <SectionTitle>Chat, Calendar, Chart & Shell</SectionTitle>
          <MessageScrollerProvider>
            <MessageScroller className="h-32 rounded-lg border p-3">
              <MessageScrollerViewport>
                <MessageScrollerContent>
                  <MessageScrollerItem>
                    <Message>
                      <MessageContent>
                        <Bubble variant="message">Show revenue by region.</Bubble>
                      </MessageContent>
                    </Message>
                  </MessageScrollerItem>
                  <MessageScrollerItem>
                    <Trace>
                      <TraceLine>
                        <TraceIcon>
                          <SparklesIcon />
                        </TraceIcon>
                        <TraceTitle>Queried models.deals</TraceTitle>
                      </TraceLine>
                    </Trace>
                  </MessageScrollerItem>
                </MessageScrollerContent>
              </MessageScrollerViewport>
            </MessageScroller>
          </MessageScrollerProvider>
          <div className="flex flex-wrap items-start gap-4">
            <div className="rounded-lg border">
              <Calendar mode="single" defaultValue="2026-12-04" />
            </div>
            <div className="flex min-w-44 flex-1 flex-col gap-3">
              <ChartContainer
                config={{ sales: { label: 'Sales', color: 'var(--chart-1)' } }}
                className="h-16"
              >
                <div className="text-muted-foreground flex h-full items-center justify-center rounded-md border text-xs">
                  <InfoIcon className="me-1.5 size-3.5" />
                  Chart container
                </div>
              </ChartContainer>
              <SidebarProvider className="min-h-0 rounded-xl border">
                <Sidebar collapsible="none" className="w-36">
                  <SidebarContent>
                    <SidebarGroup>
                      <SidebarMenu>
                        <SidebarMenuItem>
                          <SidebarMenuButton isActive>
                            <DashboardIcon />
                            <span>Sales</span>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                        <SidebarMenuItem>
                          <SidebarMenuButton>
                            <DashboardIcon />
                            <span>Marketing</span>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      </SidebarMenu>
                    </SidebarGroup>
                  </SidebarContent>
                </Sidebar>
                <SidebarPane className="m-1.5 min-h-16 p-2 text-xs md:rounded-md">Sidebar pane</SidebarPane>
              </SidebarProvider>
            </div>
          </div>
        </div>
      </section>
    </>
  )
}
