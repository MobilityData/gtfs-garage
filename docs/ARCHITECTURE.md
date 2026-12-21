# Architecture

## Tech stack

| Layer | Choice | Why |
|---|---|---|
| Query engine | [DuckDB](https://duckdb.org) | Reads CSV directly with real SQL, indexes nothing, loads nothing. Opening a feed costs the time to declare a view, not the time to import a database. |
| API | [FastAPI](https://fastapi.tiangolo.com) + uvicorn | Implements the contract declared in `docs/GtfsGarageAPI.yaml`, serving models generated from it. |
| Frontend | TypeScript, built with [Vite](https://vite.dev), no framework | The UI is a table and a map; a framework would add a dependency the tool does not need, and plain modules keep the door open to shipping it as a custom element. |
| Map | [MapLibre GL JS](https://maplibre.org) | Same renderer as mobilitydatabase.org, so the two look alike. |
| Basemap | [OpenFreeMap](https://openfreemap.org) Positron, configurable | Keyless and unmetered, and self-hostable if the map ever has to work offline. |
| Packaging | hatchling | Ships the schema document and the built frontend as package data. |

## Layers

```
gtfs-garage <feed.zip>
        │
        ▼
   cli.py ──────────────► server/app.py  create_app()
                                │
                                ├── server/state.py    FeedRegistry: the one loaded feed
                                ├── server/routes.py   HTTP only: validate, delegate, map errors
                                ├── quality/           tours, saved tours, demo feeds (see QUALITY.md)
                                └── gtfs_garage_gen/   models generated from the spec
                                            │
                                            ▼
                                  core/  (no web framework)
                                     ├── feed.py      GTFS files → DuckDB views
                                     ├── workspace.py where a run writes, and what it keeps
                                     ├── schema.py    reads data/gtfs-schema.json
                                     ├── filters.py   UI filters → parameterised SQL
                                     ├── queries.py   table summaries, pages, distinct values
                                     ├── geojson.py   DuckDB rows → GeoJSON
                                     ├── service.py   calendars → dates, patterns, weekdays
                                     ├── overview.py  what the feed is, in counts
                                     ├── network.py   routes and timetables, from four files
                                     └── lines.py     each row's line, as gtfs-validator counts it
```

### The two halves of the interface

`queries.py` and `geojson.py` answer *what the feed says*: a page of a file, a
layer of its geometry. Nothing is computed that the feed does not already
contain, which is what lets the file browser claim to show a feed exactly as it
is written.

`service.py`, `overview.py` and `network.py` answer *what the feed means*: which
dates a service runs on, which dates are the same kind of day as each other,
what one route looks like when its four files are read together. None of these
figures exists in the feed as a column.

They are separate modules, and the interface keeps them separate too, because
the second kind of answer is only trustworthy if the first is reachable from it.
Every derived figure carries the ids needed to open the rows behind it, and the
file browser is never more than one click away - a reader who distrusts a number
can go and count it. That is also why the derived views are optional on the
source interface: a host that implements only the table endpoints gets the file
browser alone rather than summaries it cannot substantiate.

### The same answer in two places

The derived views exist twice: in `core/`, served over HTTP, and in
`web/src/sources/explore/`, computed in a browser against Parquet by DuckDB-WASM.
That is duplication, and it is deliberate - the static deployment has no server
of ours anywhere, so there is nobody to ask.

It is kept to the smallest possible surface. The SQL is the same SQL, because
both runtimes send it to the same engine; only the way tables are named and
values are bound differs. The genuinely duplicated logic is
`explore/derive.ts`, a port of the pure functions in `core/service.py` -
pattern grouping, pattern naming, the weekday profile - and nothing else.

What keeps the two equivalent is `scripts/integrations.sh conformance`, which
asks both for the same payloads over the same feed and diffs them field by
field. It is not ceremony: it caught a stop list that decoded to nothing in the
browser and passed silently, and an `any_value()` in both implementations that
returned a different example trip on each run. The second was a defect in the
payload itself rather than in either implementation - a response that changes
without the data changing cannot be cached, diffed, or checked - and both sides
now use `min()`.

Two rules fell out of it, and both are worth keeping:

- **No locale anywhere in a payload.** `%b` and `toLocaleDateString` give
  different month names on different machines, and `localeCompare` gives a
  different sort order. Pattern names use a spelled-out month table and
  code-point ordering on both sides.
- **Nothing non-deterministic in an aggregate.** `any_value` is the obvious way
  to pick a representative row and the wrong one.

**`stop_times.txt` is the constraint.** It is the file that makes a feed large -
tens of millions of rows where everything else has thousands - so the three
views that open first are built never to read it. A date's trip count is the
per-service trip counts summed over the services active that day: one small
group-by, whatever the feed's size. Only two views read it - the route card and
the timetable - and both only through a semi-join on that route's own trips,
narrowed to the day's services *inside* that join rather than by a second pass.
`tests/test_performance_guards.py::TestTheDerivedViewsStayOffTheBigFile` asserts
that rather than trusting it.

`workspace.py` owns every directory the tool creates. A feed does not make its
own scratch any more; it is handed a slot, which outlives it — that is what lets
a feed be reopened from the Parquet it was converted to rather than fetched and
converted again, and what lets the interface say what is on disk and delete it.
The slot layout is deliberately the one `export_parquet` writes, so reopening is
`GtfsFeed(slot.parquet_dir)` and takes no special path through the loader.

The rule that makes the rest work: **nothing under `core/` imports a web
framework.** That is what lets another project depend on the query layer without
inheriting FastAPI, and `tests/test_layering.py` enforces it rather than trusting
it. The core is its own distribution, `gtfs-garage-core`, built from `core/`
and imported as `gtfs_garage_core`; `gtfs_garage.core` is kept as an alias of
it, and `tests/test_core_package.py` holds its dependencies to DuckDB.
`convert.py` is the conversion one table at a time - register, convert, write
the manifest - which `GtfsFeed` uses and a caller with a memory limit can drive
itself.

### What is built to be used from outside

The seams below exist for reuse, and each is enforced rather than merely intended -
which is the only reason to trust them.

**The GTFS description.** `schema/gtfs.yaml` is the source — LinkML, one class
per file. It describes every CSV file GTFS defines plus `locations.geojson`,
and its field names and presence agree exactly with `google/transit`'s published
reference. `docs/SCHEMA.md` counts them, from the schema itself.

GTFS's facts are carried by LinkML's own constructs: field types are `types`
with a `range` naming one of GTFS's field types, enumerations
are `enums`, foreign keys are a `range` pointing at the referenced class,
primary keys are `identifier` or — where GTFS keys a file on more than one
column — `unique_keys`, and conditional requirement is `rules`.

`locations.geojson` is a GeoJSON document rather than a CSV, so it is described
twice: `LocationsGeoJson` / `Feature` / `Geometry` are its structure, and
`locations` is the flat projection the viewer browses and that
`stop_times.location_id` points at. **A class is a file of rows unless it is
contained** — `tree_root`, or the range of an `inlined` slot, means it is part
of another structure — which is how the generator tells the two apart without
anything being marked up for its benefit.

Some conditions reach outside the single row a rule is evaluated against —
"required when the feed has more than one agency" is a question about
`agency.txt`, not about the row in front of you. Those fields are annotations
rather than rules, and each states a `conditionScope` naming what settles it.
`row_context` means it varies row by row on something the row does not carry,
such as whether a `stop_time` is its trip's first or last.

**`feed` means one answer covers the whole column, so the viewer gives it.**
`table_summaries` runs the field's check once against the loaded feed, and the
header reads *Required in this feed (agency.txt has 3 rows)* rather than quoting
the rule and leaving the reader to apply it. The evidence is shown because the
answer should be checkable, and the condition is kept beside it because an
answer that hides its rule cannot be argued with.

**A check says what it does rather than naming itself.** It is a record — `kind`
plus arguments — not a label:

```json
"conditionCheck": {"kind": "row_count", "file": "agency", "minimum": 2}
```

This matters because `gtfs-schema.json` is published for other projects to read.
A `kind` is a vocabulary: implement `row_count` once and every field using it
becomes answerable, in any language, without this repository's Python. `CHECK_PARAMETERS` in the generator rejects a kind it does not know,
or one missing an argument, so a check that could not be carried out fails the
build rather than shipping.

A check returns nothing when the feed lacks the file it reads, and an
unrecognised kind is ignored — the document ships in the wheel and can be newer
than the Python beside it. None of this reports a violation: it says what GTFS
requires of this feed, not whether the feed complies, which is
`gtfs-validator`'s job.

**What a value must look like is published too, under `fieldTypes`.** GTFS's
field types are stated once each, with the reference's own description and,
where GTFS spells out a format, a `pattern` or a `minimum`/`maximum`:

```json
"COLOR": {"description": "A color encoded as a six-digit hexadecimal number…",
          "pattern": "^[0-9A-Fa-f]{6}$"}
```

`queries.py` flattens a column's type onto the column, as it already does for an
enum's values, and `web/src/ui/values.ts` applies the pattern before any
formatting. So the rule has one home. The formatters keep only what a regular
expression cannot do — rejecting `20260231`, which is eight digits and not a
date; building a colour swatch; refusing a URL scheme that would execute.

Two constraints follow from a pattern crossing into the browser. It is compiled
once and cached, never per cell, because a feed can have sixty million rows; and
one that will not compile is skipped rather than thrown, because no value may
ever be blanked. `tests/test_schema.py` holds every published pattern to a
syntax subset that means the same thing in Python and JavaScript and rejects
nested quantifiers, so a pattern cannot be added that hangs the viewer on one
cell.

`data/gtfs-schema.json` is generated from it by `scripts/build-schema-json.sh`
and committed. Two reasons it is a separate artifact rather than a duplicate:

- **It is what gets published.** LinkML is an authoring format; a flat JSON is
  what another project consumes, the way `gbfs-json-schema` publishes JSON
  Schema and generates bindings rather than shipping its models. A consumer
  wanting GTFS's foreign keys should not need a YAML parser, let alone LinkML.
- **It ships in the wheel.** `schema/` is not package data, and reading YAML at
  runtime would add a dependency to a package that other projects embed - it
  has four.

Generated-and-committed can drift, so
`test_the_packaged_json_matches_the_linkml_source` regenerates and compares.
Nothing in `web/` reads either file today: the frontend receives schema facts
through `ColumnInfo` on `/api/tables`, so the server is the only reader.

**`gtfs_garage_core`** (`gtfs-garage-core`, also importable as `gtfs_garage.core`) — feed loading, conversion to Parquet one table at a time, filters to SQL, table summaries,
pagination, distinct values, GeoJSON. What reusing it buys over rewriting is the
parts that are easy to get subtly wrong: the null-versus-empty filter semantics,
resolving links only against files a feed actually contains, and the
cursor-per-request rule that a shared DuckDB connection otherwise breaks.

**`GtfsSource`** (`web/src/sources/types.ts`) — the interface the whole UI is
written against. `RestSource` implements it over this server; any other
implementation drives the same interface unchanged, which is what makes the
viewer embeddable somewhere that has no Python server at all.

**`docs/GtfsGarageAPI.yaml`** — the HTTP contract, and the only hand-written
description of it. `scripts/api-gen.sh` generates the server's pydantic models
(`src/gtfs_garage_gen/`) and the viewer's TypeScript types
(`web/src/sources/api.gen.ts`) from it, both committed, so a clone runs without
java or the generator and a spec edit regenerates both at once.

The direction is spec-to-code because the reverse produced three descriptions of
one contract and published none of them: pydantic models written by hand, an
OpenAPI document FastAPI derived from them at runtime, and a third restatement
in TypeScript for the browser. The document existed only while the server was
running, so it could not be reviewed, diffed, or handed to a team implementing
the API — which is the one thing another project actually needs from it.

Two checks, answering different questions. `tests/test_openapi.py` runs in the
ordinary suite and needs no java: it compares the document the running app
publishes against the authored one in both directions — an endpoint served but
undeclared fails as loudly as one declared but missing, because a host
reimplementing the API from the document would never learn about the first — and
it checks each operation returns the schema the spec names, and that the spec
has not moved since the last generation. What a hash of the input cannot show is
whether the committed files are the generator's own output, so
`scripts/check-api.sh` regenerates and diffs, and the `contract` workflow runs it
on any pull request touching the spec or either generated tree.

A third test holds an exported dataset's `manifest.json` to the published
`DatasetManifest`. That one exists because `core/` cannot import pydantic, so
the writer and the document would otherwise agree only by having been edited
together.

**Models, not routers.** The generator writes FastAPI handlers too, and they are
deliberately unused: its handlers are `async def`, while every endpoint here is
a plain `def` so a blocking query runs in a worker thread rather than on the
event loop. The performance guard below asserts exactly that, so a generated
router would fail it.

**A nullable `$ref` carries no sibling description.** `nullable: true` beside an
`allOf` generates cleanly; add a `description` next to them and
openapi-generator mints a private copy of the referenced schema for that one
field - `ColumnInfoConditionOutcome` beside `ConditionOutcome`, identical and
separately maintained. The notes are YAML comments for that reason.

How a particular project should consume these is that project's decision, and a
description of someone else's architecture written from inside this repository
goes stale without anyone noticing. What is documented here is this side of the
seam: `docs/INTEGRATION.md` covers mounting the viewer and what a host has to
serve it, including the two things the API document deliberately leaves open -
CORS and authentication - because neither has an answer a server that serves the
page from its own origin ever needed.

## Request flow

Opening `trips` filtered to one route:

1. `GET /api/table/trips?filters=[{"column":"route_id","op":"eq","value":"R1"}]`
2. `routes.py` parses the JSON, rejects anything that is not a list, and hands
   plain values to `core.queries.query_table`.
3. `filters.build_where` turns the filter list into `WHERE "route_id" = ?` with
   the value bound as a parameter. Column names are checked against the table's
   real columns, never interpolated from input.
4. `query_table` counts matches, then selects one page from the DuckDB view.
5. The frontend renders the rows and, for every column the server marked as a
   foreign key, renders the value as a link.

## Design decisions

**The feed is converted to Parquet at load, having previously been read as CSV
in place.** The original reasoning was that an import step would add a wait
before the first query and a second copy on disk. Measuring a 4.5 GB feed
showed both halves of that to be wrong. The conversion takes about six
seconds, and Parquet is roughly *twenty times smaller* than the CSV it replaces,
so the extracted files are deleted afterwards and the feed ends up occupying far
less disk, not more. What it buys is large: a CSV has to be re-parsed end to end
for every `COUNT(*)`, which is why paging a 64-million-row `stop_times` cost
about two seconds per page turn, while Parquet carries its row count in the
footer and reads only the columns a query names - the same counts drop to about
five milliseconds. `--no-parquet` keeps the read-in-place behaviour for anyone
who wants it. Only files the tool extracted itself are deleted; a feed opened
from a folder reads the user's own files and those are never touched.

**Quoting is stated, not sniffed** (`QUOTE = '"'`, `ESCAPE = '"'`). DuckDB's
sniffer reads the first 20 KB of a file, so a quoted value with a newline in it
further down was read with no quote character at all, and `IGNORE_ERRORS`
silently dropped the continuation lines - truncating the value and losing the
rest of the record. GTFS mandates RFC 4180 quoting, so there is nothing to sniff.

**Every row knows its line.** A validator report locates most findings by
`csvRowNumber`, so the Quality assistant has to open the row a number names.
Position plus two answers it for an ordinary file at no cost; a file whose
physical lines and kept rows disagree gets a stored `_line` column instead,
computed by a second, Python reading of that file alone. The column is never one
of the table's columns - it is reached through `GtfsFeed.line_source` - so no
existing query, page or export changes. See [QUALITY.md](QUALITY.md#line-numbers).

**Every column is read as text** (`ALL_VARCHAR = TRUE`). A feed with a malformed
number in one row still opens; type errors are something you want to *see* in an
inspection tool, not something that should stop it loading.

**Empty fields become NULL** (`NULLSTR = ''`). This has one consequence worth
knowing: `column = ''` matches nothing, so the filter layer rewrites `= (empty)`
into `IS NULL OR = ''`. Skipping that made the "(empty)" picklist entry return
zero rows despite reporting a count.

**An empty field can still carry a value.** GTFS defines what empty means for a
handful of fields — "0 or empty - Regularly scheduled pickup" — so the schema
records it (LinkML's `ifabsent`) and the table draws it *muted and italic*, with
the rule on hover. The observable behaviour: a blank cell in one of those
columns shows the implied value in grey, a value the feed actually contains is
shown in black, and
**the raw-values toggle hides the implied one**, because raw means the characters
the file holds and here it holds none. The implied code is not always `0`: a
blank `pickup_type` means 0 and a blank `continuous_pickup` beside it means 1,
which is why it is recorded per field rather than per enumeration. A feed that
writes every value explicitly shows none of this.

**A cursor per request.** A DuckDB connection cannot serve queries issued
concurrently from different threads — results come back empty or wrong. Every
read takes `feed.cursor()`, a fresh cursor over the same in-memory database. Keep
this pattern in new code.

**Map layers stream as newline-delimited JSON.** A large feed is half a
million stops and ten million shape vertices - about 411 MB of GeoJSON, which
was fetched as three concurrent whole-document requests and parsed on the
browser's main thread. That crashed the tab. The layers now go out as a header
line carrying the total, then batches of features, so DuckDB scans each file
once and the map paints as the data arrives. Paging with offsets would have
meant one scan per page instead of one in total. With `GZipMiddleware` the whole
geometry is about 45 MB on the wire, so most of the problem was never size as
such - it was uncompressed, unchunked, and parsed in one go.

### Performance guards

Four regressions reached users before any of this existed: a load that froze the
whole server, a file scanned twice per map draw, unbounded map payloads, and a
tab killed by its own memory. Each is a structural property, so each is asserted
rather than trusted. `tests/test_performance_guards.py` runs in the default
suite and names, per test, the defect it prevents.

| Asserted | Because |
|---|---|
| no endpoint is `async def` | a blocking coroutine handler runs on the event loop and starves every other request |
| a layer walks `shapes` once | `routes_geojson` used to re-query it by id, reading the file twice |
| query count is identical across feed sizes | a per-shape lookup is invisible on a fixture and fatal on a real feed |
| both line layers share one vertex budget | a budget each silently permits twice the geometry |
| stop features carry exactly `stop_id` and `stop_name` | one unread property is a string per stop, and feeds have hundreds of thousands |
| layers are NDJSON and gzipped | buffering or sending raw is hundreds of MB the browser cannot take |
| redraws are logarithmic in layer size (`web/src/map/redraw.test.ts`) | `setData` re-indexes everything, so redrawing on a timer is quadratic |
| drawing the map adds under `MAX_MAP_HEAP_MB` (`tests/browser/`) | the crash was heap, which no server-side test can see |
| every deployment is driven in a browser (`scripts/integrations.sh`) | a Back button that existed only inside the file browser was invisible in an embedded viewer the moment a derived view opened, and no unit test could see it |
| the viewer filters nothing by date until a reader picks a day | a page that arrives already narrowed by a day nobody chose reads as a bug in the data |
| a timetable reads `stop_times` once, through its own route-day | the second view that has to read the big file; a pass per direction or per trip would be the regression |
| a focused route draws its lines *and* its stops, and says what it drew | three versions of the map focus shipped something wrong - an empty map for a route with no shapes, a deselected route when the network was shown, and a route with no stops on it - each found by a reader rather than by the code |
| both implementations of the derived views agree (`integrations.sh conformance`) | one answer in two places drifts unless something compares them |

Two things learned writing them, worth keeping:

**Assert the delta, not the total.** The browser guard first asserted total tab
heap under a ceiling. Every regression tried still passed, because most of the
tab is MapLibre, the basemap and the page. It now measures the tab with the map
hidden, draws it, and asserts the difference - where the geometry is the
majority of the number and a doubling fails.

**A guard is only worth keeping if it fails.** Each was checked by reintroducing
the defect it describes and confirming the failure. That caught two tests of my
own that asserted something trivially true, and one that injected a "regression"
which turned out not to cost anything: storing a layer's features in `AppState`
adds nothing, because `setData` already makes MapLibre retain the same object.

Timing is deliberately not asserted. `scripts/benchmark.sh` measures a generated
feed and never fails: a shared runner varies enough that any threshold either
flakes or is too loose to catch anything.

**The benchmark is a comparison, not a number.** An absolute figure on a pull
request is unreadable - nobody goes and finds `main`'s run to weigh it against.
So the `benchmark` job measures the branch *and* its merge base **on the same
runner, seconds apart**, and posts the difference as a comment that updates in
place. Same-runner is the whole point: a baseline recorded on another machine
differs by more than most real regressions, which makes cross-run timings worth
nothing.

Three things make the report honest:

- **Exact metrics are separated from timings.** Payload bytes, feature counts,
  vertex counts and row totals are deterministic for a fixed input, so any
  change in one is a real change and is flagged. Timings are shown but labelled
  as moving with the runner. Mixing the two is what makes benchmark comments get
  ignored.
- **The harness is pinned, only `src/` varies.** `benchmark.py`, its comparison
  script and `tests/conftest.py`'s feed generator are copied to `/tmp` before the
  base is checked out, and run from there. Otherwise a branch that changes the
  generated feed would be comparing two different experiments - and a script the
  branch *adds* does not exist in the base checkout at all.
- **A base that will not benchmark is reported, not hidden.** When the base
  predates a metric the branch adds, its run fails; the comment then shows the
  branch alone and says why.

The comment is best-effort. A pull request from a fork, and every Dependabot one,
gets a read-only token that `permissions:` cannot elevate, so commenting fails
there - which is why the report goes to the job summary first and the numbers
survive either way. `pull_request_target` would fix that and is deliberately not
used: it runs with a writable token against a branch the repository does not
control.

### When the map draws less than the feed contains

Route and shape geometry is thinned when a feed exceeds `MAX_MAP_VERTICES`
(`core/geojson.py`), currently **600,000 vertices**. A vertex is one row of
`shapes.txt`, so this is a threshold you can read straight off the sidebar. The
rule is:

```
step = ceil(rows_in_shapes_txt / MAX_MAP_VERTICES)   # every step-th point is kept
```

| Rows in `shapes.txt` | Step | Vertices drawn |
|---|---|---|
| up to 600,000 | 1 | all of them - the feed exactly |
| 1,200,000 | 2 | ~600,000 |
| 6,000,000 | 10 | ~600,000 |
| 10,435,496 (DELFI Germany) | 18 | ~580,000 |
| 20,000,000 | 34 | ~588,000 |

**One budget for the whole map, not one per layer.** The `routes` and `shapes`
layers are both drawn from `shapes.txt` into the same browser heap, so they
share a single step. Budgeting them separately quietly allowed twice the
intended geometry, which is how a tab still reached a gigabyte and died. The
`stops` layer is never thinned at any size: a stop is one point, so half a
million of them cost far less than the lines do. The `locations` layer — a flex
feed's on-demand zones, drawn as filled polygons — is not thinned either, and is
not counted against the budget: a feed carries tens to hundreds of zones of a
few hundred vertices, which is three orders of magnitude below what the budget
exists to ration. A feed with no `locations.geojson` streams a `total: 0` header
and draws nothing, exactly as a feed with no `shapes.txt` already does.

So the observable behaviour is: **a feed with 600,000 shape rows or fewer is
drawn exactly; past that, lines lose intermediate points in proportion and
nothing else changes.** No shape, stop or route is ever omitted at any size, and
every line keeps its first and last point and at least two points. The step
travels in each layer's stream header and the map states which layers were
simplified, so a coarse line is never passed off as the feed's own geometry.

Row counts change nothing else. Table paging, filters, counts and the load
report behave identically at every size.

**Why 600,000.** The ceiling is what a browser survives, not a preference.
Measured on the 4.5 GB DELFI feed: drawing every vertex crashes the tab
outright. At a million per layer the map completed but peaked near a gigabyte of
JS heap, and opening a table afterwards was still enough to kill it. At 600,000
for the map as a whole the same feed peaks around 590 MB while drawing and
settles near 370 MB with every layer up, and survives browsing the largest
tables. Re-measure before raising it.

Two things that cost memory for nothing were removed rather than budgeted for:
`location_type` and `parent_station` were sent for every stop and read by
nothing, and the entire routes collection was retained in `AppState` to answer a
single id lookup that two ids per route now answer.

Deduplicating near-identical shapes would raise the effective detail for free
and is the obvious next step: a large feed emits a distinct `shape_id` per
trip pattern, so many of its shapes are the same corridor drawn again.

**A feed is borrowed for the length of a request, not just grabbed.** Loading a
feed replaces the previous one, which closes its DuckDB connection and deletes
the files behind it. `FeedRegistry.reading()` counts readers so a replaced feed
survives until the last request using it has finished. This was latent while
`POST /api/load` was an `async def` that held the event loop - nothing else ran
concurrently to be broken. Making the load run in a worker thread fixed the
frozen interface and made this reachable, and streaming responses make it
sharper still, because their cursor is still in use after the handler returns.

**Tiles when tippecanoe is there, GeoJSON otherwise.** Once a feed opens, the
server builds its routes and stops as PMTiles with tippecanoe in the background,
and the map switches to them when they are ready; until then, and whenever no
tiles come, it draws GeoJSON from the feed. The desktop app carries tippecanoe
on macOS and Linux. tippecanoe has no Windows build
([felt/tippecanoe#133](https://github.com/felt/tippecanoe/issues/133)), so on
Windows, and in a pip install without it, the map always draws from the feed,
and says so on the map: large feeds draw more slowly there.

**The map is self-contained.** Route geometry comes from the feed's own
`shapes.txt`, joined through `trips` to pick a representative shape per route and
coloured with the feed's `route_color`. Only two things cross the network: the
MapLibre library (a CDN script) and the basemap tiles. Neither involves
mobilitydatabase; what was borrowed is the styling recipe, not the data.

**The basemap is a setting, and every preset is keyless.** Providers change
their terms - a watermark demanding an API key can appear on a service that was
previously open - so the tile source is configuration rather than a constant, and
`none` is a supported value. Attribution is declared alongside each preset
because it is a licence obligation under ODbL and CC BY, and an upstream style
may not carry any. A vector basemap is fetched and merged into the style rather
than referenced by URL, so the feed's layers still exist from the first frame.

**Links are resolved against the feed.** Most GTFS files are optional, so the
relationships in `data/gtfs-schema.json` are filtered against what the loaded
feed actually contains. A feed without `fare_rules.txt` is never offered a link
to it.

**Sources and layers are declared in the initial map style**, not added in a
`load` handler. `load` only fires after the first paint, so in a background tab —
where `requestAnimationFrame` never runs — layers added that way never exist and
the feed silently never reaches the map.

**Load metrics measure the work a load already does**, and never add any.
Forcing an extra scan per file would give a cleaner throughput number at the
price of making every load slower, which is the wrong trade for a tool whose
point is opening a feed now.

The phase list reports each phase against the storage it actually ran on, in
order: unzip, read headers (`CREATE VIEW` over `read_csv`, which resolves the
column list off the start of each CSV), convert, then count rows.

**The per-file table shows one timing, not two.** It used to show the header
read beside the row count, which stopped making sense once conversion became the
default. Counting rows no longer reads anything: Parquet keeps the row count in
its footer, so `COUNT(*)` is a flat fraction of a millisecond whatever the row
count - on a 160,000-row file, 0.18 ms converted against 30 ms as CSV. Worse,
the two were measured against *different* storage, since the header read happens
on the CSV before conversion and the count on the Parquet after it, so reading
them side by side told you nothing.

What the column shows now is what the load actually did to that file: its
conversion time by default, or its row count under `--no-parquet`, with the
heading changing to match. A file that would not convert keeps its CSV view and
shows an em dash rather than borrowing the other mode's number.

**The metrics are collected in `core/` but published from `server/`.** `core`
stays framework-free, so `feed.py` accumulates plain dataclasses
(`FeedStats`, `FileStats`) and `server/routes.py` hands them out as the
generated pydantic shapes the spec declares - the same split as everything else
here. It is also why `manifest.json` is written by `core/` as a plain dict and
checked against the generated model from a test rather than built with it.

**The feed lives on the app instance**, not in a module global, so tests can
build isolated apps and two servers in one process do not share state. A load
that fails leaves the previous feed working: the new feed is opened before the
old one is closed.
