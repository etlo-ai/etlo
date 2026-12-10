import { SectionTitle } from '~/components/section'
import { EllipsisIcon, PlusIcon, RefreshCwIcon, SearchIcon } from 'lucide-react'
import { InfoIcon, SuccessIcon, WarningIcon } from '~/components/icons'
import { PageBody } from '~/components/page-body'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '~/components/ui/alert'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '~/components/ui/card'
import { Checkbox } from '~/components/ui/checkbox'
import { ChipGroup } from '~/components/ui/chip-group'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '~/components/ui/field'
import { FilterChip } from '~/components/ui/filter-chip'
import { Input } from '~/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'
import { ItemButton, ItemGroup } from '~/components/ui/item'
import { Kbd } from '~/components/ui/kbd'
import { Label } from '~/components/ui/label'
import { RadioGroup, RadioGroupItem } from '~/components/ui/radio-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { Separator } from '~/components/ui/separator'
import { Slider } from '~/components/ui/slider'
import { SwatchPicker, SwatchStrip } from '~/components/ui/swatch'
import { Switch } from '~/components/ui/switch'
import { TabCount, Tabs, TabsContent, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { Textarea } from '~/components/ui/textarea'
import { Toggle } from '~/components/ui/toggle'
import { ToggleGroup, ToggleGroupItem } from '~/components/ui/toggle-group'
import { SpecimenOverlaysAndData } from '~/features/specimen/specimen-overlays'
import { SpecimenPageChrome } from '~/features/specimen/specimen-page-chrome'
import { SpecimenSetup } from '~/features/specimen/specimen-setup'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { createStore } from '~/lib/store'

const createSpecimenSliderStore = () => createStore(60, (_read, set) => ({ set }))

const SWATCHES = [
  { value: 'c1', color: 'var(--chart-1)', name: 'Chart 1' },
  { value: 'c2', color: 'var(--chart-2)', name: 'Chart 2' },
  { value: 'c3', color: 'var(--chart-3)', name: 'Chart 3' },
]

export function SpecimenComponents() {
  const sliderStore = useLocalStore(createSpecimenSliderStore)
  const sliderValue = useStore(sliderStore)

  return (
    <PageBody className="pb-12">
      <div className="flex flex-col gap-8">
        <section className="flex flex-col gap-3">
          <SectionTitle>Buttons, Badges, Toggles & Tabs (h-7.5)</SectionTitle>
          <div className="flex flex-wrap items-center gap-2">
            <Button>Primary</Button>
            <Button variant="secondary">Secondary</Button>
            <Button variant="outline">Outline</Button>
            <Button variant="ghost">Ghost</Button>
            <Button variant="destructive">Destructive</Button>
            <Button variant="text" size="inline">
              Inline link
            </Button>
            <Button variant="plain" size="inline">
              Plain trigger
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline">
              <PlusIcon />
              Default 30px
            </Button>
            <Button variant="outline" size="sm">
              <PlusIcon />
              Small 24px
            </Button>
            <Button variant="outline" size="xs">
              <PlusIcon />
              XS 20px
            </Button>
            <Button variant="ghost" size="icon" aria-label="Sync now" tooltip="Sync now">
              <RefreshCwIcon />
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="Add source" tooltip="Add source">
              <PlusIcon />
            </Button>
            <Button variant="ghost" size="icon-xs" aria-label="More actions" tooltip="More actions">
              <EllipsisIcon />
            </Button>
            <Button pending>Save changes</Button>
            <Button variant="outline" pending>
              <RefreshCwIcon />
              Sync now
            </Button>
            <Button variant="outline" disabled>
              Disabled
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge>Secondary</Badge>
            <Badge variant="outline">Outline</Badge>
            <Badge variant="outline" mono>
              models.deals
            </Badge>
            <Badge variant="info">Info</Badge>
            <Badge variant="success">Success</Badge>
            <Badge variant="warning">Warning</Badge>
            <Badge variant="destructive">Destructive</Badge>
            <Kbd>⌘</Kbd>
            <Kbd>K</Kbd>
            <Toggle variant="outline" defaultPressed>
              Toggle
            </Toggle>
            <ToggleGroup value={['a']} variant="outline">
              <ToggleGroupItem value="a">Day</ToggleGroupItem>
              <ToggleGroupItem value="b">Week</ToggleGroupItem>
            </ToggleGroup>
            <FilterChip label="Period" value="Last 30 days" active trailing="chevron" />
            <ChipGroup
              aria-label="Width"
              value="half"
              onValueChange={() => {}}
              options={[
                { value: 'half', label: 'Half', tooltip: 'Half width' },
                { value: 'full', label: 'Full', tooltip: 'Full width' },
              ]}
            />
          </div>
          <div className="flex flex-wrap items-center gap-6">
            <Tabs defaultValue="bar-1">
              <TabsList variant="bar" aria-label="Views">
                <TabsTrigger value="bar-1">Sales overview</TabsTrigger>
                <TabsTrigger value="bar-2">Data</TabsTrigger>
              </TabsList>
              <TabsContent value="bar-1" />
            </Tabs>
            <Tabs defaultValue="failed">
              <TabsList variant="bar" size="sm" aria-label="Checks">
                <TabsTrigger value="all">
                  All <TabCount>12</TabCount>
                </TabsTrigger>
                <TabsTrigger value="failed">
                  Failed <TabCount>2</TabCount>
                </TabsTrigger>
                <TabsTrigger value="passed">
                  Passed <TabCount>10</TabCount>
                </TabsTrigger>
              </TabsList>
              <TabsContent value="failed" />
            </Tabs>
          </div>
        </section>

        <Separator />

        <section className="grid gap-6 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>Form Controls & Inputs</CardTitle>
              <CardDescription>
                Default controls are 30px with border-only focus and faint placeholders.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="spec-input">Search</FieldLabel>
                  <InputGroup>
                    <InputGroupAddon>
                      <SearchIcon />
                    </InputGroupAddon>
                    <InputGroupInput id="spec-input" placeholder="Search…" />
                    <InputGroupAddon align="inline-end">
                      <Kbd>/</Kbd>
                    </InputGroupAddon>
                  </InputGroup>
                  <FieldDescription>InputGroup with icon and shortcut badge.</FieldDescription>
                </Field>
                <div className="flex items-center gap-2">
                  <Input defaultValue="models.deals" aria-label="Table name" />
                  <Select defaultValue="daily">
                    <SelectTrigger className="w-36" aria-label="Cadence">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="daily">Daily</SelectItem>
                      <SelectItem value="hourly">Hourly</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <Textarea rows={2} placeholder="Notes…" aria-label="Notes" />
                <div className="flex flex-wrap items-center gap-4">
                  <Label className="gap-2 font-normal">
                    <Checkbox defaultChecked />
                    Enabled
                  </Label>
                  <Label className="gap-2 font-normal">
                    <Switch defaultChecked />
                    Live sync
                  </Label>
                  <RadioGroup defaultValue="a" aria-label="Sync mode" className="flex items-center gap-3">
                    <Label className="gap-1.5 font-normal">
                      <RadioGroupItem value="a" />
                      Snapshot
                    </Label>
                    <Label className="gap-1.5 font-normal">
                      <RadioGroupItem value="b" />
                      Incremental
                    </Label>
                  </RadioGroup>
                </div>
                <Slider
                  value={sliderValue}
                  min={0}
                  max={100}
                  step={1}
                  onValueChange={sliderStore.set}
                  aria-label="Contrast"
                />
                <div className="flex items-center gap-4">
                  <SwatchPicker aria-label="Color" value="c1" colors={SWATCHES} onValueChange={() => {}} />
                  <SwatchStrip
                    colors={['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)']}
                    className="w-24"
                  />
                </div>
                <FieldError>Example selectable validation error.</FieldError>
              </FieldGroup>
            </CardContent>
          </Card>

          <div className="flex flex-col gap-3">
            <SectionTitle>Alerts & List Items</SectionTitle>
            <Alert variant="muted">
              <InfoIcon />
              <AlertTitle>Muted notice</AlertTitle>
              <AlertDescription>Calm inline note with selectable text.</AlertDescription>
            </Alert>
            <Alert variant="info">
              <InfoIcon />
              <AlertDescription>Agent updated 2 widgets in your draft.</AlertDescription>
              <AlertAction>
                <Button size="xs">Keep</Button>
              </AlertAction>
            </Alert>
            <Alert variant="success">
              <SuccessIcon />
              <AlertDescription>0 offending rows on the latest build.</AlertDescription>
            </Alert>
            <Alert variant="warning">
              <WarningIcon />
              <AlertDescription>Engine is newer than this desktop app.</AlertDescription>
            </Alert>
            <Alert variant="destructive">
              <WarningIcon />
              <AlertDescription>Connection refused on port 5432.</AlertDescription>
            </Alert>
            <ItemGroup className="rounded-lg border p-1">
              <ItemButton size="row" selected>
                Last 30 days
              </ItemButton>
              <ItemButton size="row">Last 90 days</ItemButton>
              <ItemButton
                size="row"
                trailing={
                  <Button variant="ghost" size="icon-xs" aria-label="More actions" tooltip="More actions">
                    <EllipsisIcon />
                  </Button>
                }
              >
                <span className="truncate">All time (hover for the trailing action)</span>
              </ItemButton>
            </ItemGroup>
            <ItemGroup>
              <ItemButton size="sm" className="flex-col items-start gap-0.5" selected>
                <span className="font-medium">Weekly pipeline review</span>
                <span className="text-muted-foreground text-xs">Edited 5m ago</span>
              </ItemButton>
              <ItemButton
                size="sm"
                className="flex-col items-start gap-0.5"
                trailing={
                  <Button variant="ghost" size="icon-xs" aria-label="Delete chat" tooltip="Delete chat">
                    <EllipsisIcon />
                  </Button>
                }
              >
                <span className="font-medium">Revenue by region</span>
                <span className="text-muted-foreground text-xs">Edited 2d ago</span>
              </ItemButton>
            </ItemGroup>
          </div>
        </section>

        <Separator />
        <SpecimenPageChrome />
        <Separator />
        <SpecimenOverlaysAndData />
        <Separator />
        <SpecimenSetup />
      </div>
    </PageBody>
  )
}
