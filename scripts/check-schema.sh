#!/usr/bin/env bash
#
# Check schema/gtfs.yaml and schema/extensions/*.yaml as LinkML, and that the
# committed documents match them.
#
source "$(dirname -- "$0")/_common.sh"
ensure_python schema

echo "==> validating schema/gtfs.yaml and schema/extensions/*.yaml as LinkML"
python - <<'PY'
from pathlib import Path

from linkml.generators.pythongen import PythonGenerator
from linkml.generators.jsonschemagen import JsonSchemaGenerator

# Generating is the strict check: it is what rejects illegal constructs such as
# a class with more than one `identifier`, which a plain YAML parse accepts.
for schema in ["schema/gtfs.yaml", *sorted(str(path) for path in Path("schema/extensions").glob("*.yaml"))]:
    for generator in (PythonGenerator, JsonSchemaGenerator):
        generator(schema).serialize()
    print(f"    {schema}: ok")
PY

# Compared against the files' own current content rather than against git, so
# this says the same thing in CI and in a working tree with other edits.
fresh="$(mktemp "${TMPDIR:-/tmp}/gtfs-schema.XXXXXX")"
fresh_extensions="$(mktemp "${TMPDIR:-/tmp}/extensions.XXXXXX")"
trap 'rm -f "$fresh" "$fresh_extensions"' EXIT

echo "==> checking the packaged documents are in sync"
python scripts/build_schema_json.py --out "$fresh" >/dev/null
python scripts/build_extensions_json.py --out "$fresh_extensions" >/dev/null

check() {
    local packaged="$1" generated="$2" source="$3"
    if ! diff -q "$generated" "$packaged" >/dev/null; then
        echo "ERROR: $packaged does not match $source." >&2
        echo "Run: scripts/build-schema-json.sh, and commit the result." >&2
        diff -u "$packaged" "$generated" | head -40 >&2
        exit 1
    fi
}
check core/src/gtfs_garage_core/data/gtfs-schema.json "$fresh" schema/gtfs.yaml
check core/src/gtfs_garage_core/data/extensions.json "$fresh_extensions" schema/extensions/
echo "    packaged documents are in sync"
