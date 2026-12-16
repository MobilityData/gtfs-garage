#!/usr/bin/env bash
#
# Generate the packaged schema documents: gtfs-schema.json from schema/gtfs.yaml,
# and extensions.json from schema/extensions/*.yaml.
#
# Usage:
#   build-schema-json.sh [--schema PATH] [--out PATH]
#
# The options apply to gtfs-schema.json only; with any given, extensions.json is
# left alone. The generated files are committed; scripts/check-schema.sh checks
# they agree with their sources.
#
source "$(dirname -- "$0")/_common.sh"
ensure_python schema

python scripts/build_schema_json.py "$@"
if [ $# -eq 0 ]; then
    python scripts/build_extensions_json.py
fi
