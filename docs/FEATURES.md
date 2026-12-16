# Features

## Explore

- **Overview.** Who runs the feed, what they run, how big it is, when it expires
  and which optional parts of GTFS it uses. Every figure links to the rows it
  was counted from.
- **Pick a day, or don't.** Nothing is filtered by date until you choose one.
  **Jump to** offers today, the next Saturday, and the feed's first and last day.
- **Service days.** One band per kind of day across the feed's whole range, so
  you can see where the schedule changes.
- **Routes.** Filter by mode, agency, how much a route runs, or what is missing
  (colour, short name, trips). Each option shows how many routes it would leave.
- **A route.** Its directions, headsigns, stop patterns with their share of
  trips, and its week. The map shows that route alone.
- **Timetable.** Stops down, trips across, for one route on one day. A trip that
  skips a stop leaves a gap. Click a trip, stop or time to see it on the map or
  in `stop_times.txt`.

## Files

- **Every file, as written,** with row counts and a raw view.
- **Linked IDs.** Every foreign key links to the row it names; an ID column
  links back to the rows that use it.
- **Filters without SQL.** Column, operator, value. Enumerated columns offer the
  values present, with counts.
- **Extensions.** Files that are not GTFS's are grouped by the extension that
  defines them, with a link to its documentation, or listed as other files. A
  file is matched on its name and its columns, since the same name means
  different things in different feeds, and a matched file gets the same links
  and picklists as a GTFS file. Supported: TODS.

## Map

- Stops, shapes coloured by `route_color`, and flex zones from
  `locations.geojson`.
- Rows have buttons to highlight a stop, shape, route or zone.
- Turn it off and none of its data is fetched.

## Feeds

- **Open from anywhere:** a `.zip` or folder, dropped or chosen, a local path or
  a URL.
- **Large feeds:** converted once to Parquet at load. Every stop, route and
  shape is drawn; past 600,000 `shapes.txt` rows, lines are simplified and the
  map says so.
- **What it cost:** each load reports its download, unzip and conversion times,
  and the size and row count of every file.
- **Pick up where you left off:** converted feeds are kept in the
  [workdir](USAGE.md#the-workdir) and reopen instantly.

## Quality

Load gtfs-validator's `report.json` and **Quality** lists its findings, most
severe first. **Explain** walks through one finding: it opens the rows the
notice names, draws what it means on the map, and says how to fix it. See
[QUALITY.md](QUALITY.md).

## Navigation

Every view is a URL and a history entry, so Back works and a view can be shared.
