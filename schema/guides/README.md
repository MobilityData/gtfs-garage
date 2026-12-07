# Quality guides

One file per gtfs-validator notice code, describing how the Quality assistant
walks a reader through that notice. See `docs/QUALITY.md` for the format and
the action vocabulary, and `schema/validator/rules.json` for the fields each
notice's samples carry.

After editing, run `scripts/build-guides.sh`. It checks every guide against the
vendored rules and writes `src/gtfs_garage/data/guides.json`, which the viewer
reads. A code with no guide here still gets a walkthrough, derived from the
fields of its samples.

Write a guide only when it shows more than that derived walkthrough does. The
derived one already opens every row a sample names by line, compares a pair
of rows, looks up a missing parent and draws stops, routes and shapes on the
map. A guide earns its place with what it cannot do: a timeline, calendar,
timetable or chart, measuring or sequencing on the map, the file or column
list, colours, or rows found by key in other files. Notices about one value in
one row, such as an invalid email or a forbidden field, are left to it.
