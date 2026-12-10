# Etlo

Local-first dashboards: connectors pull data into a warehouse on the user's machine, models transform it, and
dashboards read the results.

## Data and what reads it

**Connector**:
The definition of how to read one kind of API, file or database: its settings, its streams and how each is read.
Built in, or part of the project, where it was written or added from the community.
_Avoid_: integration, plugin

**Built-in connector**:
A connector written as code and shipped with the app, for what a declarative spec can't express: files, local
sources and databases. The agent never writes one.
_Avoid_: code connector, native connector

**Browser transport**:
How a declarative connector reads a website: its requests are sent from inside a signed-in page, or its records are
read from the page with selectors. A connector with it is a scraper; the other transport is HTTP.
_Avoid_: scraper connector, web connector

**Browser host**:
What runs a browser-transport connector's pages for the engine, one session per source, under the same network
rules as a connector's fetch. The desktop app is one; without a host, such sources don't sync.
_Avoid_: browser runtime, headless browser

**Website session**:
The cookies and storage a browser host keeps for one source, from the user signing in to the site themselves.
When its `signedIn` check fails, or the site answers with a CAPTCHA or block page, the source needs to **sign in
again**; deleting the source deletes its session. A connector's tests keep a session of their own, which its next
source takes over when it is added (the **hand-over**), so a sign-in made while the agent built it carries on.
_Avoid_: login, credentials, browser profile

**Needs repair**:
A website source whose last sync failed because a stream no longer matches its site: it read no rows where its
last successful sync read some, a record lacked its primary key or a **required** column, or a response lost a
path the mapping read when the connector was last tested. The tables keep what they had. The source's **Fix with
agent** opens a new chat holding the failure; the agent never starts a repair on its own. Apart from sign in again,
which a sign-in fixes.
_Avoid_: broken scraper, schema drift

**Fix with agent**:
The action beside a stream that is behind or needs you (see **Stream health**) for a failure of its own, offered
for a stream that **needs repair** and for any failing stream of a connector the agent can change (a declarative
spec in the project), but not for a **skipped** stream or a sign-in failure, and beside a **model** whose build or
**model check** failed. A stream **held out** keeps it. It opens a new chat whose first message, sent as the user's,
holds the failure (a stream's error and its requests in the latest sync it failed in, or a model's error, failing
checks with sample rows and recent upstream syncs); the agent fixes the definition only when it causes the failure.
_Avoid_: auto-fix, repair button

**Site inspection**:
The agent looking around a website while it builds a scraper: one page in the connector's test session, shown to the
user beside the chat, which the agent opens, navigates, scrolls, clicks links and pagination of, and reads (its
requests, their responses, its markup). It types nothing and submits nothing, and its results never carry the
session. One at a time per engine.
_Avoid_: crawl, browsing session

**Hook**:
Logic at one named point of a declarative connector's read, written as an expression, that gets data and returns
data. The first point is records from a page, which turns one page's response into that page's records.
_Avoid_: custom component, plugin, callback, extension, script (a stream script is JavaScript and sends requests)

**Stream script**:
The JavaScript a project connector carries for one stream, which decides that stream's requests and their order
where the declarative spec has no mechanism for them. It is handed the means to send a request to the connector's
API, to wait and to log, and nothing else; what a response's records are and how they are stored stay the spec's. A
connector with one stays in the project and is never published.
_Avoid_: custom code, connector code, code stream, code connector, hook (which is an expression)

**File stream**:
A declarative stream whose data is one or more files: its response body, or files the response names on hosts the
connector declares. It is read as it arrives—unwrapping ZIP and gzip containers and parsing JSON Lines, CSV/TSV,
XML or a streaming JSON array—and handed on in pages like fetched pages, so files of any size sync; a file away
from the base URL's origin is fetched without the connector's credentials.
_Avoid_: bulk stream, download stream, export (an export job, started and polled, is a separate phase)

**Export job**:
An asynchronous API read declared on a stream that creates a job, polls until it is ready or empty, and feeds the
job's result into a file stream or paged read.
_Avoid_: async retriever, report job, bulk job

**Dynamic schema**:
Columns a declarative stream discovers at sync time, either from a metadata source before reading or by evolving
columns from incoming records as they arrive.
_Avoid_: schemaless, auto-schema, runtime schema

**Stream template**:
A declarative stream definition that instantiates zero or more synced streams at discover time, one per record of a
discovery stream or per entry of a structured list setting.
_Avoid_: dynamic stream factory, generated stream, report template

**Structured list**:
A connector setting holding repeatable entries of named sub-fields, such as user-defined custom reports, where each
entry can feed a stream template and each sub-field can draw from static values or an option stream.
_Avoid_: repeater, object array, custom report config

**Community**:
The hosted set of connectors anyone can add to a project, published by Etlo and later by contributors. A
project copies a connector in from it; nothing runs from the community directly, so a project works without it.
_Avoid_: catalog, library, marketplace, registry

**Community connector**:
A declarative connector as the community holds it, under an author-scoped id (`@author/slug`) and a version. A project
that adds it gets a copy under a free local id and remembers which community connector, version, and base hash the copy
came from.
_Avoid_: catalog connector

**Project connector**:
A connector that belongs to the project, whether the agent or the user wrote it or it was added from the
community. One added from the community remembers which community connector, version, and base hash it came from, and
can be updated to a newer version as long as it hasn't been edited since.
_Avoid_: custom connector

**Publish**:
Sending a project connector to the community under `@author/slug`, at a version newer than the one the community holds,
so that anyone can add it.
_Avoid_: upload, contribute, share

**Community handle**:
The lowercase author name (`@<handle>`) a person claims in the **community** to **publish** connectors under, scoping
each **community connector** they publish to `@<handle>/<slug>`. Reserved names cannot be claimed, and releasing a
handle frees it only once it holds no live connectors.
_Avoid_: publisher name, author alias, author namespace

**Publishing key**:
The secret credential generated when a **community handle** is claimed and kept on that machine to authorize **publish**
and handle-release requests for it; the **community** holds only its hash.
_Avoid_: publish token, contributor token, publisher key

**Source**:
One configured use of a connector, with its own settings, credentials and schedule, whose synced tables live in a
schema named after it.
_Avoid_: connection, integration

**Account**:
Who a source's credential belongs to in its API, by the id and label its connector reads with it. A credential for
another account makes a new source, so two accounts' data never mix in one source's tables.
_Avoid_: user, identity, login

**Typed host**:
A host a source reaches because one of its settings gives the whole address, as a self-hosted tool's URL does, or
a database's host and port, which are confirmed together. Nothing is sent to it until it is a confirmed host.
_Avoid_: custom host

**Table picker**:
The list of a database's tables a database source is added and edited with: each table's kind, rows, size and
whether the source's role may read it, read from the database with the settings as typed. Nothing is ticked at
first, and the source reads only the tables ticked, the inverse of a connector's streams, which sync unless turned
off.
_Avoid_: table selector, stream list

**Confirmed host**:
A typed host the user confirmed when adding or editing a source: the settings form shows it under the settings
("Requests and credentials will go to …") and saving confirms it, or Confirm beside that line does with nothing
changed, for an address the agent or a file wrote. Only the user confirms one, never the agent, and the
confirmation is kept with the source's credentials outside the project, so a hand edit can't confirm one.
_Avoid_: allowed host, trusted host

**Dial**:
How a built-in connector reaches a host that isn't HTTP: it asks the runtime for a connection to a confirmed host
and port and gets a stream back, or a refusal. The runtime's side of the connector process opens it, under the
rules the fetch keeps; the connector never opens a socket itself.
_Avoid_: socket, raw connection

**Confirmed script host**:
A host outside a browser-transport connector's hosts that its pages load scripts from, listed by the connector and
confirmed by the user when adding a source. It serves scripts only. Kept like a confirmed host.
_Avoid_: CDN host, third-party host

**Approved POST**:
A POST a connector's syncs may send only once the user approved it when adding a source. A browser-transport
connector lists each of its POSTs as a read, and every one is approved. On HTTP connectors, a stream's own reading
POST and read POSTs listed for a stream script are sent without asking; user-approved account-changing HTTP POSTs are
planned but not yet shipped. Any unlisted POST, and every PUT, PATCH and DELETE, is refused. Kept like a confirmed
host.
_Avoid_: allowed POST, whitelisted request, write

**Approved statements**:
The statements a database source may run that are not reads: those that make, change and drop its own publication
and replication slot. The user approves them when choosing logical replication; it never writes rows. Kept like a
confirmed host.
_Avoid_: setup script, write access

**Option stream**:
A hidden stream whose records are a setting's options: what the form offers to pick, and every value a list
setting holding All syncs.
_Avoid_: picker stream, listing

**Model**:
A SQL query in the project whose result is kept as a table, for metrics, dashboards and other models to read; it is
rebuilt when what it reads changes.
_Avoid_: view, transform

**Dimension**:
A named column declared on a **model** that **metrics** and queries can filter or break down by.
_Avoid_: breakdown attribute, semantic field

**Metric**:
A named, governed calculation in the **project** with a stable id, defined either as a SQL aggregate expression over
one **model** or as a **derived metric** over other metrics, read by the agent, the **MCP server** and dashboard
**widgets**.
_Avoid_: semantic measure, KPI definition, business indicator

**Derived metric**:
A **metric** computed by an expression over two or more other **metrics**, whose legs aggregate independently to the
requested **grain** and **breakdown** before joining so rows never multiply across models.
_Avoid_: composite metric, ratio metric, blended metric

**Unreadable metric**:
A file under `metrics/` that holds no valid **metric** (broken JSON, invalid shape, invalid SQL expression or a missing
column on its **model**). It fails closed on its own without affecting other metrics or dashboards.
_Avoid_: broken metric, invalid metric

**Model check**:
A rule attached to a **model** that verifies its rebuilt rows before they replace its live table: a blocking check
that fails keeps the earlier live table in place, while a warning check lets the new table publish with a warning.
_Avoid_: assertion, model test, invariant, data contract

**Reader**:
A **model** (through its SQL or its **model checks**), a **metric** (reading a model or another metric), or a
**dashboard** (through its SQL or metric-backed **widgets**) that depends on a given table or metric; deleting what it
reads breaks it.
_Avoid_: dependent, consumer

## Dashboards

**Dashboard**:
A document in the project, read top to bottom, of blocks that show the warehouse's data, and the filters that
narrow what they show.
_Avoid_: report, board

**Unreadable dashboard**:
A file under `dashboards/` that holds no dashboard this version reads: its JSON is broken, or it holds a value the
dashboard's shape doesn't. It is listed under its file name, opening it says what is wrong with the file, and it
can be deleted; the other dashboards are not affected.
_Avoid_: broken dashboard, invalid dashboard, corrupt dashboard

**Block**:
One entry of a dashboard: a widget or a text block.
_Avoid_: card, tile

**Widget**:
A block with one query whose result it draws, as a number, a chart or a table.
_Avoid_: card, chart (which is only some widgets), question

**Live value**:
A value inside a text block's text that is read from a widget of the same dashboard, or from the dashboard's
filters, each time the dashboard is shown, so a sentence stays true after a sync and follows the filter values.
_Avoid_: live block (it is no kind of block), live text, placeholder (what a widget's SQL holds for a filter),
variable, token

**Palette**:
The five colors a widget draws its series in, chosen per widget by name. The default palette is the theme's; the
others are Etlo's, the same in every theme apart from a shift in lightness so they read on the theme's cards.
_Avoid_: color scheme, chart theme, color set

**Filter**:
An input shown above a dashboard's blocks whose value a widget's query can read; a widget reads only the filters it
names.
_Avoid_: parameter, variable

**Linked filter**:
A select **filter** whose available options are narrowed by one or more other **filters** on the same **dashboard**.
_Avoid_: cascading filter, dependent filter, chained filter

**Period**:
The span of dates a dashboard shows, chosen with a date filter: a rolling span ending today, a calendar span, or
fixed dates.
_Avoid_: date range (the filter type, not the span), time frame

**Grain**:
The size of the buckets a time series is drawn in: day, week, month, quarter or year.
_Avoid_: granularity, time grouping, interval, resolution

**Open bucket**:
The bucket of a time series that contains today, so its value is a total so far; a chart draws it hatched or dashed.
_Avoid_: open period, current period (a period is the span the dashboard shows), partial bucket

**Comparison period**:
The earlier span a value is compared with: the span of equal length before the period, or the same span a year
earlier; a period that hasn't ended compares with the same point of the earlier one.
_Avoid_: previous period (one kind of comparison period), baseline

**Explore view**:
One widget or **metric** opened on its own, where anyone who can read it changes how it is cut and drawn: its filter
values, grain, breakdown, narrowings, **comparison**, **calculation** and chart type, and the rows behind a point.
Opened from a dashboard, it starts with the dashboard's filter values; opened from a metric, it starts with the
metric's default period and grain.
What a person sets there is theirs and is not kept: it changes neither the dashboard nor the project, though a
link to it opens the same cut. The dashboard editor has none.
_Avoid_: drill-down, detail view, fullscreen, zoom

**Comparison**:
A **comparison period** drawn beside a single-series time chart in the **explore view**, aligned bucket by bucket with
the current **period** so changes and pace read directly off the chart.
_Avoid_: compare-with, period-over-period

**Calculation**:
A viewer-chosen transformation applied across a time series's buckets in the **explore view**, such as a cumulative
running total or a rolling average.
_Avoid_: table calculation, series transform

**Breakdown**:
The **dimension** (or widget column) whose values split a widget's or metric query's values into series. A widget lists
the columns it can be broken down by, its author's choice among them the default; in the explore view a person picks
another, or none. One applies at a time. Rows with no value in the column are a series of their own; more values than
the palette has colors show as the largest and "Other".
_Avoid_: series (what a breakdown produces: the lines or bars), group by, split

**Widget rows**:
The rows a widget computes its values from: which rows count, its filters applied, before any grouping. A SQL widget
states one row set or none; a **derived metric** carries one row set per leg.
_Avoid_: base table, detail query, underlying data

**Point**:
One drawn value of a widget: a bar, a slice, a dot on a line or a cell.
_Avoid_: data point, mark, datum

**Rows behind**:
The rows a point's value was computed from: the **widget rows**, narrowed to the point. They are every row in the
point's group, those a measure skipped included, as the orders not refunded are behind a refund rate. A comparison
value has them too, read for the comparison period, and so has "Other": the rows outside the values shown. On a
**derived metric**, rows behind are shown per leg—one set for each input metric narrowed to the same point. Only a
widget that states its rows (or reads metrics that do) has them, and a point they can't be narrowed to in full has
none.
_Avoid_: drill-down, underlying records, show rows, details

**Narrowing**:
One value of one column (or shared **dimension**) of the **widget rows** that a person keeps in the explore view
("Only EMEA"): the widget is then computed from the rows with that value alone, whatever its breakdown. It is how a
value is followed: break down by region, keep EMEA, break down by plan. It lasts as long as the explore view's other
settings, accepts any column of its backing **model** on a single-model **metric** and any shared dimension across every
leg of a **derived metric** or multi-metric widget, and requires a widget that states its rows (or reads metrics).
_Avoid_: explore filter, drill filter, cross-filter, slice (a filter belongs to the dashboard and its author)

## The dashboard editor

**Draft**:
A dashboard as one person is editing it, held by the engine beside the saved dashboard. Every change in the
dashboard editor, by hand or by the agent, goes into it, and the canvas runs it. Done saves it as one project
change; Discard drops it.
_Avoid_: working copy, unsaved changes

**Step**:
One entry of a draft's undo history, which undo and redo move by: a change by hand, with the keystrokes that follow
it in the same field, or every edit of one agent turn.
_Avoid_: edit, change (a step may hold several), history entry (a saved project change's)

**Agent's change**:
The step an agent turn made in a draft, outlined on the canvas with the blocks and filters it touched, until the user
answers it: **Keep** accepts it, **Undo** takes it back as one step, which redo brings back. Any other step ends it
and keeps what the agent did, since Undo could then no longer take back the agent's edits alone.
_Avoid_: suggestion, proposal, agent edit

## Themes

**Theme**:
A named look the whole app is drawn in, dashboards included: its colors, fonts and corner radius, and optionally a
backdrop and theme CSS. It holds a light variant, a dark variant, or both. A person picks a light theme and a dark
theme for themselves, the same one unless they choose otherwise. Their themes belong to their desktop app, not to a
workspace or the project, so they apply to every engine opened in it, and two people see the same dashboard each in
their own theme.
_Avoid_: skin, color scheme, appearance (which is light or dark)

**Built-in theme**:
A theme shipped with the app, Etlo's stock look among them. It can't be changed; editing one makes a copy.
_Avoid_: preset, system theme

**Appearance**:
Light or dark: which variant of the theme is drawn. The user sets it to system, light or dark; system follows the
OS.
_Avoid_: mode, color scheme, theme (for light or dark)

**Color role**:
One named job a color does in the app, such as the page background, muted text, a keyword in code or a chart's
third series. A theme gives every color role a color in each of its variants. A text role's color is adjusted in
lightness until it reads on the surface it sits on, whoever picked it. The roles for good, warning and bad may
change hue with the theme, and are kept apart from each other.
_Avoid_: token, variable, swatch, role (which is an account's)

**Seed**:
One of the few choices a theme is made from: an accent color and a contrast, set once, and a background color for
each variant, which can also set an accent of its own. Every color role's color is worked out from the seeds,
unless the theme sets that role by hand.
_Avoid_: base color, primary color, input

**Unreadable theme**:
A theme folder that holds no theme this version reads: its file is broken, or it holds a value a theme's shape
doesn't. It is listed under its folder name, says what is wrong, and can't be picked; the other themes are not
affected. When it was the theme in use, the app is drawn in the stock look.
_Avoid_: broken theme, invalid theme, corrupt theme

**Trust screen**:
A screen the user has to be able to read as Etlo wrote it: where they confirm a host, accept a bastion's host key,
approve requests, sign in or set up, manage members, manage **access tokens**, enter the agent's API key or confirm a deletion. It takes a
theme's colors and fonts, and never its theme CSS or backdrop.
_Avoid_: security dialog, protected screen, system UI

**Backdrop**:
An image, a gradient or a scene a theme draws behind the whole window, the app's surfaces lying over it as tinted
glass. The tint never goes below what keeps text readable. A scene is an SVG picture the theme holds as text, which
may move with CSS and must stand still when the system asks for reduced motion. It is only ever drawn as an image,
where it runs no script and loads nothing; a text check refuses one that would load, run or move with SMIL before
it is kept (ADR 0028).
_Avoid_: wallpaper, background image, background (which is a color role)

**Heading font**:
The font a theme names for titles: page, dialog and sheet titles, the title of an empty state, a dashboard's title
and the two largest headings in its text.
It follows the interface font when the theme names none, and may be any font.
_Avoid_: title font, display font (a kind of bundled font)

**Display font**:
A bundled font drawn for titles and too showy for running text, such as Fraunces or Doto. It is offered only for a
theme's heading font, which may be any font.
_Avoid_: heading font (the theme's font for titles, whatever it is), title font

**Theme CSS**:
Styling a theme carries on top of its colors, for what color roles can't express. It loads nothing, and never
reaches a trust screen. Text it restyles is not kept readable for it, so it can be switched off apart from the rest
of the theme. Only the names the app publishes for it stay the same between versions.
_Avoid_: custom CSS, snippet, stylesheet

## Syncing

**Snapshot**:
A read that takes every record a stream holds now.
_Avoid_: full sync, full refresh, full load

**Incremental**:
A read that takes only the records past the stream's cursor.
_Avoid_: delta sync

**Scheduled snapshot**:
A **snapshot** of an incremental stream, read once its last one is older than the stream's setting (seven days by
default for a Postgres table read by a cursor, and for a partitioned one followed by **logical replication**, whose
truncated partitions send no change), so rows deleted in the source are marked deleted and rows the cursor missed
are read again. The cursor carries on from it. A table followed by logical replication that isn't partitioned has
none: every change to it arrives.
_Avoid_: periodic refresh, full resync

**Resync**:
A read of one stream, or of every stream of a source that is on, again from its start, asked for by hand: the
stream's cursor is dropped and the next sync reads it whole in its mode. In merge its table keeps its rows until the
read completes, and the rows it didn't return are then marked deleted. One that fails is read whole again by the
next sync.
_Avoid_: reset, full refresh, re-import

**Logical replication**:
A read of a database's tables that takes their changes (rows added, changed and deleted) from the database's
write-ahead log, in the order they were committed, from where the last sync stopped.
_Avoid_: CDC, WAL sync, log-based sync

**Replication slot**:
The database's own note of how far a source has read its write-ahead log. The database keeps every change after it
until the source reads on.
_Avoid_: slot (alone), WAL cursor (a cursor is a stream's)

**Lost slot**:
A **replication slot** the database dropped or invalidated, or one that moved past what the warehouse holds, so the
changes since the last sync can't be read from it. The next sync makes it again and reads every table by
**snapshot**.
_Avoid_: broken slot, slot reset

**Publication**:
The list of tables, kept in the database, whose changes logical replication reads.
_Avoid_: replication set, subscription

**Cursor**:
The value of a stream's cursor field, such as `updated_at`, that its records have been read up to; the next sync
reads from it.
_Avoid_: bookmark, watermark, high-water mark

**Cursor column**:
The column of a database table that the user names as its cursor field, an integer or a timestamp every insert
and update sets; it makes the table **incremental**. A table without one is read by **snapshot**.
_Avoid_: watermark column, replication key

**Checkpoint**:
State committed during a sync together with the records read before it, so a stopped sync resumes there.
_Avoid_: savepoint

**Read for the whole source**:
One read that feeds every table of a source, its records each naming their table, with one checkpoint for the
source that commits every table together. The connector is told of each checkpoint once it is committed.
_Avoid_: multi-stream read, source stream

**Partition**:
One run of a stream's request, for one value of a list setting, one parent record, or one combination of such
values, with its own cursor.
_Avoid_: slice, shard, substream

**Window**:
A time range of the cursor field that one read covers; a stream read in windows checkpoints window by window.
_Avoid_: interval, slice

**Lookback**:
How far before the cursor a read starts, so changes that arrive late aren't missed.
_Avoid_: overlap

**Sync run**:
One execution of a source's sync, from the row the engine opens in the source's history to how it ended:
**succeeded**, **partial** (see **Partial run**), **failed**, or **stopped**, a stopped run recorded by why: the
user or the agent stopped it (*stopped*), the stall watchdog did (*stalled*), or the app closed during it
(*interrupted*). It keeps each of its streams' **stream outcome**, what it read, the lines its connector logged and
its trace.
_Avoid_: execution, sync attempt, sync (for one run; a source's sync is the ongoing thing)

**Run event**:
One thing a runner reports as a **sync run** moves, in order: the connector it opened, the streams it planned, a
stream started, a stream ended with its **stream outcome**, progress, a wait the API declared, a line the connector
logged, a commit landed while a stream is read, tables committed once it ended, and how it ended. The engine works
the run's outcome, its error and where it was out of them; a runner reports and decides nothing. Facts, in this
glossary, are what is known before a run starts (a connector's name, origin and streams).
_Avoid_: runner event, fact (for something that happened in a run), sync event (the engine's announcement to the
views)

**Run record**:
What the engine's run in progress yields when a **sync run** ends, worked out from its **run events**: the fields
the run's row takes (its outcome, error and failure kind, what it read, its streams, warnings and notes) plus the
summary line and the log level its announcement uses. The engine writes and announces it and derives nothing from it.
_Avoid_: run outcome, run result, sync result

**Partial run**:
A sync run in which some streams synced and others failed, or were **skipped** because a parent stream they read
couldn't be. A failing stream ends only itself, a stalled one included; its tables keep what earlier syncs stored.
_Avoid_: partial success, degraded sync

**Stream outcome**:
How one run ended one of its streams: **succeeded**, **failed** (its read or write failed, or it stalled),
**skipped** (a parent stream it reads couldn't be read), **stopped** (the run was reading it when the user stopped
it or the app closed) or **unread** (the run ended before reaching it). How the run itself ended is its **sync
run**'s outcome. Each stream outcome moves the stream's record on, from which its **stream health** is worked out.
_Avoid_: stream status, stream ending, stream result

**Stream record**:
The current facts about one of a source's streams, kept apart from the runs so they outlive them: when it last
succeeded, its failures in a row and since when, its latest error and its kind, whether it is **held out**, and the
parent it was last skipped under. Each **stream outcome** moves it on, a fix saved for it or its source signing in
brings it back, and removing the stream from its connector forgets it. Its **stream health** is worked out from it
together with the source's latest run and its stream settings, which it only reads.
_Avoid_: ledger, standing, stream state

**Stream health**:
How one of a source's streams is doing, worked out from its record, which outlives the runs: **new** before any
success or failure, **fresh** with no failure since its last success, **behind** once it has failed since, **needs
you** after a needs-repair failure or 3 failures in a row over at least a day, and **off** when turned off. A
skipped stream needs you when its parent does, and is behind otherwise. Each of its tables shows it, with its own "updated": the stream's last success.
The source's status counts it ("2 tables need you", "Partly synced").
_Avoid_: stream status (how one run ended it is its **stream outcome**), table status

**Source status**:
The one thing a source's views say about it, the first that applies of an ordered list the engine works out:
syncing, needs the desktop app, schedule paused, sign in again, never synced, its last sync stopped, stalled or
interrupted, N tables need you, partly synced, sync failed, or synced N ago. Its card, a dashboard and the chat's
context card all show it; toasts announce events instead. In code, `SourceState`, the `state` of a source's
overview (`SourceOverview`).
_Avoid_: sync state, source health

**Queued**:
A sync asked for that waits for its turn before it reaches its connector. The engine process has one sync line
(`SyncLine`) for every workspace it serves: it runs at most `maxSyncs` syncs at once (`ETLO_MAX_SYNCS`), and a
workspace's website syncs take turns among themselves for its one browser view. A queued sync starts once a sync
turn is free and, for a website sync, the browser view is too; of those that may start, the one asked for first
does, the scheduler's by when they fell due. So a website sync waiting for the browser view lets a later sync
start, and keeps its place for when the view is free. A queued source is syncing as far as its **source status**
goes, and its card says "Queued" in place of "Syncing".
_Avoid_: pending sync, waiting sync

**Held out**:
A stream that needs you, left out of scheduled syncs so it stops failing every run, with every stream last skipped
under it, since reading one would read it again; Sync now still reads them. A success, a fix saved for it, or the
source signing in brings it back.
_Avoid_: paused stream, disabled stream (off is the user's choice)

**Misfit**:
A value that doesn't fit its column's type (`'abc'` in a BIGINT column, a date-time that names no zone): it is
stored as NULL and listed in the row's `_sync_errors` with its column, a preview of the value and why. The record
lands; only the value doesn't. A misfit in a key column fails the stream instead, since a NULL key would merge records.
_Avoid_: type error, coercion failure

**Landed table**:
One table a stream writes in the warehouse, the live table its readers see together with the stage that feeds it:
the stream's own table or a **child table**. Its columns are the declared ones in the types they are stored as,
then the runtime's bookkeeping (`_sync_errors`, `_synced_at`, and `_deleted` on the stream's own). A stream's
landed tables are the one place that says what those tables look like.
_Avoid_: destination table, target table, physical table

**Child table**:
A landed table holding an array field of a stream's records, one row per item, named `<stream>_<singular>` and
keyed by columns that hold its parent's key; a parent's items are replaced along with the parent.
_Avoid_: nested table, sub-table, array table

## Project and its history

**Workspace**:
The folder on the user's machine that holds one project together with its synced data, settings and secrets.
_Avoid_: project (for the folder as a whole)

**Project**:
The versioned definitions in a workspace: its sources, models, **metrics**, dashboards, project connectors, **project
context** and project timezone. Data, settings and secrets are not part of it.
_Avoid_: repo, config

**Project context**:
The **project**'s plain-Markdown business knowledge (`context.md`) — definitions, fiscal calendar, caveats and domain
rules — versioned with the project and read by the agent and the **MCP server**. Distinct from per-message UI context.
_Avoid_: project memory, knowledge base, workspace rules

**Project timezone**:
The timezone a project's days start in, one for everyone who opens it: it decides today, where each bucket and each
period begins, and the time of day a point in time is shown at. A calendar date in the data is a day already and is
never moved by it.
_Avoid_: report timezone, workspace timezone, timezone setting (settings are not part of a project), user timezone

**Project change**:
One edit to the project, with a message saying what it did, that becomes a history entry of its own or part of an
agent turn's entry.
_Avoid_: save, write, mutation

**Agent turn**:
One request to the agent and everything it changed in answer; the project changes made in it become a single
history entry, undone together.
_Avoid_: run, session

**Value change**:
A widget whose result differs after an agent turn from before it, because of what the turn changed in the project.
A widget that moved only because new data arrived is not one.
_Avoid_: data diff, diff (a history entry's, of files), agent's change (the step in a draft), impact

**Hand edit**:
A change to project files made outside Etlo, in an editor or by another tool, which history records as its
own entry before the next project change.
_Avoid_: external change, outside change

## The agent

**Agent provider**:
The company whose models the agent runs on: Anthropic or OpenAI.
_Avoid_: backend, vendor

**Provider sign-in**:
The user's own Claude or ChatGPT login, which the agent runs on in place of an API key, using that plan's usage.
_Avoid_: subscription, account, login

**Provider CLI**:
The provider's own command-line agent, Claude Code or Codex, that an agent turn on a provider sign-in runs in.
_Avoid_: binary, runtime, launcher

**CLI session**:
The provider's CLI's own record of a thread's conversation, kept by the CLI, which the thread's next agent turn on
the same provider sign-in continues. Switching sign-in or to an API key leaves it behind, and so does moving into or
out of the dashboard editor, whose instructions differ.
_Avoid_: session (for an agent turn), conversation

**Context note**:
The lines the engine opens a user message with for the agent: the dashboard the user was looking at when they sent
it and, in the dashboard editor, the selected block, the filter values and (on the latest message only) the draft.
In the explore view it holds the widget, how it is cut there and the point the user clicked. The thread keeps each message's context, so an earlier "this" keeps its meaning.
_Avoid_: system prompt (for what changes per message), selection context

## The MCP server

**MCP server**:
A workspace's opt-in endpoint that exposes its warehouse, models, dashboards, lineage and sync health to outside AI
clients such as Claude Desktop, Claude Code and Cursor.
_Avoid_: context layer, AI integration, external MCP

**Access token**:
A named, revocable credential created for an outside client to authenticate to a workspace's **MCP server** under a
role, and to nothing else (distinct from an agent provider's API key). It is shown once when created; where accounts are
on, it follows its creator's membership and stops working if they are removed.
_Avoid_: MCP key, personal access token

**Trust envelope**:
What the **MCP server** says about how far a number can be trusted, on every `query_widget`, `query_metric` and `run_query` answer:
the project timezone, the oldest last successful sync among the upstream streams, and a warning for each upstream
stream that is not fresh (see **Stream health**), is syncing or is overdue, each upstream model whose last build
failed, and each column feeding the result that has **misfits**. In code, the `trust` field.
_Avoid_: trust block
