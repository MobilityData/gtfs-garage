#!/usr/bin/env python
"""Generate the packaged extensions document from schema/extensions/*.yaml.

Each extension is one LinkML file importing `schema/gtfs.yaml`, so its fields
can name GTFS's types, enumerations and files. Its own files are flattened with
the same code as GTFS's (`build_schema_json.build`), into one document keyed by
extension, then by file. GTFS's own files are not repeated in it.

What an extension adds that GTFS has no need for, in schema-level and class
annotations:

    ext_short_name, ext_owner, ext_published, ext_reliability
                        - who publishes the reference, when, and what kind of
                          reference it is
    ext_signature       - on a slot: a column a file must have to be taken for
                          this one. Without any, the required columns are, and
                          without those, the primary key.
    ext_needs_companion - on a class: files of the same extension, one of which
                          the feed must also have, for a file whose name and
                          columns are too common to say anything on their own.
    ext_supplements     - on a class: the GTFS file it adds to and modifies.
                          Its fields are copied in, optional but the primary
                          key, ahead of the class's own.
    ext_file            - on a class: the file it describes, where that is not
                          the class's name. LinkML will not let an extension's
                          class share a name with a GTFS class it imports, and
                          some extension files do share a GTFS file's name.

Run after editing an extension:

    scripts/build-schema-json.sh
"""

from __future__ import annotations

import argparse
import copy
import json
from pathlib import Path

import yaml

from build_schema_json import annotation, build, primary_key_slots

COMMENT = (
    "GENERATED - do not edit. Edit schema/extensions/*.yaml and run "
    "scripts/build-schema-json.sh; scripts/check-schema.sh fails when this file is "
    "out of date. GTFS extensions: files that are not in GTFS, grouped by the "
    "extension that defines them, with where each extension is documented. Fields "
    'use the shape of gtfs-schema.json, whose "fieldTypes" they share. A file is '
    "taken for an extension's when the feed's file has every column in its "
    '"signature".'
)

RELIABILITY = ("governed_standard", "government_spec", "tool_documentation", "vendor_reference")


def supplement(gtfs_class: dict, own: dict) -> dict:
    """A supplement file's class: the GTFS file's fields, then its own.

    Every copied field is optional: a row that updates or deletes names only its
    key and what changes. An empty value means "leave as is", so nothing GTFS
    says an empty value means carries over either, and neither do conditions.
    A single-column key points at the GTFS row the supplement row modifies.
    """
    keys = primary_key_slots(gtfs_class)
    attributes: dict = {}
    for name, slot in (gtfs_class.get("attributes") or {}).items():
        slot = copy.deepcopy(slot or {})
        for dropped in ("required", "ifabsent", "rules"):
            slot.pop(dropped, None)
        notes = slot.get("annotations") or {}
        for dropped in ("gtfs_condition", "gtfs_required", "gtfs_empty_means", "gtfs_forbidden"):
            notes.pop(dropped, None)
        if slot.pop("identifier", None):
            slot["range"] = own["_supplements"]
        if name in keys:
            notes["ext_signature"] = True
        slot["annotations"] = notes
        attributes[name] = slot
    attributes.update(own.get("attributes") or {})

    built = {key: value for key, value in own.items() if key not in ("attributes", "_supplements")}
    built["attributes"] = attributes
    built["unique_keys"] = {"primary_key": {"unique_key_slots": sorted(keys)}}
    return built


def signature(cls: dict) -> list[str]:
    attributes = cls.get("attributes") or {}
    marked = [name for name, slot in attributes.items() if annotation(slot or {}, "ext_signature")]
    if marked:
        return marked
    required = [name for name, slot in attributes.items() if (slot or {}).get("required")]
    return required or sorted(primary_key_slots(cls))


def extension(path: Path, gtfs: dict) -> tuple[str, dict]:
    source = yaml.safe_load(path.read_text(encoding="utf-8"))
    reliability = annotation(source, "ext_reliability")
    if reliability not in RELIABILITY:
        raise ValueError(f"{path.name}: ext_reliability must be one of {', '.join(RELIABILITY)}")

    own: dict[str, dict] = {}
    for name, cls in (source.get("classes") or {}).items():
        cls = cls or {}
        target = annotation(cls, "ext_supplements")
        if target:
            if target not in gtfs["classes"]:
                raise ValueError(f"{path.name}: {name} supplements {target}, which GTFS does not define")
            cls = supplement(gtfs["classes"][target], {**cls, "_supplements": target})
        own[name] = cls

    # Resolved against GTFS's types, enumerations and files, so `range: trips`
    # is a link to trips.txt here exactly as it is in GTFS. Emitted: only its own.
    merged = {
        "classes": {**{k: v for k, v in gtfs["classes"].items() if k not in own}, **own},
        "enums": {**(gtfs.get("enums") or {}), **(source.get("enums") or {})},
        "types": gtfs.get("types") or {},
    }
    flattened = build(merged)["tables"]

    tables: dict[str, dict] = {}
    for name, cls in sorted(own.items(), key=lambda item: annotation(item[1], "ext_file") or item[0]):
        entry: dict = {}
        if cls.get("description"):
            entry["description"] = " ".join(str(cls["description"]).split())
        if cls.get("see_also"):
            entry["documentation"] = cls["see_also"][0]
        target = annotation(cls, "ext_supplements")
        if target:
            entry["supplements"] = target
        entry["signature"] = signature(cls)
        companions = annotation(cls, "ext_needs_companion")
        if companions:
            entry["needsCompanion"] = str(companions).split()
        entry["fields"] = flattened[name]["fields"]
        tables[annotation(cls, "ext_file") or name] = entry

    documented = {
        "title": source.get("title") or source["name"],
        "shortName": annotation(source, "ext_short_name") or source.get("title") or source["name"],
        "owner": annotation(source, "ext_owner"),
        "version": str(source["version"]) if source.get("version") else None,
        "published": str(annotation(source, "ext_published") or "") or None,
        "reliability": reliability,
        "documentation": (source.get("see_also") or [None])[0],
        "description": " ".join(str(source.get("description") or "").split()),
        "tables": tables,
    }
    return source["name"], documented


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gtfs", default="schema/gtfs.yaml")
    parser.add_argument("--extensions", default="schema/extensions")
    parser.add_argument("--out", default="core/src/gtfs_garage_core/data/extensions.json")
    args = parser.parse_args(argv)

    gtfs = yaml.safe_load(Path(args.gtfs).read_text(encoding="utf-8"))
    extensions = dict(extension(path, gtfs) for path in sorted(Path(args.extensions).glob("*.yaml")))

    document = {"$comment": COMMENT, "reliability": list(RELIABILITY), "extensions": extensions}
    Path(args.out).write_text(json.dumps(document, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    files = sum(len(e["tables"]) for e in extensions.values())
    print(f"wrote {args.out}: {len(extensions)} extensions, {files} files")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
