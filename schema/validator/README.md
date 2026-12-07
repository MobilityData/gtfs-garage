# Validator rules

`rules.json` is published by gtfs-validator with every release and describes
every notice it can emit: its code, severity, summary, description, the files
and spec sections the rule reads, and the name, type and description of each
field in a sample.

It is vendored here, unedited, so that the Quality guides can be written and
checked against the notices of a known validator release.

| | |
|---|---|
| Validator version | 9.0.1 |
| Source | https://github.com/MobilityData/gtfs-validator/releases/download/v9.0.1/rules.json |

To move to a newer validator, replace the file with that release's
`rules.json` and update the version above and in `VERSION`. If the release
supports a new GTFS file, describe it in `schema/gtfs.yaml` and run
`scripts/build-schema-json.sh` and `scripts/build-schema-docs.sh`.
