# Contributing

Every script under `scripts/` sets up the environment it needs and runs from any
directory; nothing needs activating first.

## Run it

```bash
scripts/run-app.sh path/to/feed.zip          # set up, build the interface, start
scripts/run-app.sh path/to/feed.zip --dev    # hot reload for frontend and Python
```

The built interface (`src/gtfs_garage/web/`) is not in version control; CI
builds it for pull requests and releases. Frontend commands live in `web/`:
`yarn dev`, `yarn build`, `yarn typecheck`, `yarn test`.

For an environment by hand, install the core with the package so its exact pin
is met from the checkout: `pip install -e ./core -e '.[dev]'`.

## Before opening a pull request

```bash
scripts/lint-tests.sh   # flake8 + black, line length 120 (scripts/lint-write.sh fixes)
scripts/tests.sh        # pytest, branch coverage must stay >= 80%
```

If you changed `web/`: `cd web && yarn typecheck && yarn test && yarn build`.
`pre-commit install` runs the lint check on every commit.

## Other checks

| Command | What it checks |
|---|---|
| `pytest -m browser` | Map memory in a real Chromium. Needs `pip install -e ./core -e '.[dev,perf]'`, `playwright install chromium` and a built interface. |
| `scripts/benchmark.sh` | Payload sizes and phase timings on a generated feed. CI compares a pull request with its base. |
| `scripts/integrations.sh` | Each way the viewer is deployed (standalone, embedded, REST, static Parquet) plus server/browser conformance. `scripts/run-integrations.sh` serves them to look at. |
| `scripts/check-api.sh` | The generated models match `docs/GtfsGarageAPI.yaml`. |

## Desktop app

```bash
scripts/package-desktop.sh          # build, self-test and package for this computer
scripts/package-desktop.sh --open   # macOS: open the built app afterwards
scripts/package-desktop.sh --ui-test  # also open its window, click through it and quit, as CI does
```

It does what CI does on each platform and writes
`build/desktop/release/GTFS-Garage-<version>-<os>-<arch>.<dmg|zip|tar.gz>`.
The app is `src/gtfs_garage/desktop/`; packaging is `packaging/desktop/`. After
editing `packaging/desktop/icon/gtfs-garage.svg`, run
`scripts/build-desktop-icons.sh`.

Releases sign and notarize the macOS app with the `MACOS_*` organization
secrets it shares with gtfs-validator; pull request builds are unsigned.

## Conventions

- Commit messages and pull request titles follow
  [Conventional Commits](https://www.conventionalcommits.org/).
- Nothing under `core/src/gtfs_garage_core/` may import a web framework, so
  other projects can reuse the query layer. A test enforces it.
- Every database read takes its own `feed.cursor()`. A shared DuckDB connection
  returns wrong or empty results when requests overlap.
- New GTFS facts belong in `schema/gtfs.yaml`, not in Python, so the frontend
  sees them too. Edit the YAML, run `scripts/build-schema-json.sh`, and commit
  both; `scripts/check-schema.sh` (needs `'.[schema]'`) checks they agree.
- A GTFS extension is one LinkML file in `schema/extensions/`, importing
  `gtfs.yaml`, with where it is documented and how far to trust that. The same
  script builds `extensions.json` from it. Detection runs in both
  `core/.../extensions.py` and `web/src/extensions.ts`; change them together.

## Releasing

Bump the version in the pull request; every merge to `main` then releases what
changed.

- **Python:** `__version__` in `src/gtfs_garage/__init__.py` and
  `core/src/gtfs_garage_core/__init__.py`, and the `gtfs-garage-core==` pin in
  `pyproject.toml`, all to the same version. Needed for changes to the Python
  code and to `web/src/`, since the wheel ships the interface.
- **npm:** `version` in `web/package.json`, for changes to the viewer.

`release.yml` builds every file once, then publishes both Python packages to
PyPI, the viewer to npm, and a GitHub Release `v<version>` with the desktop
apps, the packages, the API spec, the schema and `SHA256SUMS`. CI refuses a
pull request that needs a bump and lacks one.
