# Notes for coding agents

Guidance for AI coding agents working in this repository. Read
[CONTRIBUTING.md](CONTRIBUTING.md) first: it has the commands, checks and
conventions. This file adds the points agents most often miss.

## Bump the versions in the same pull request

CI fails a pull request that changes a published package without bumping its
version (`.github/workflows/version-python.yml` and `version-ui.yml`). Bump in
the branch before opening the pull request.

| Changed paths | Bump |
|---|---|
| `web/src/**` (tests excepted), `web/package.json`, `web/vite*.config.ts`, `web/tsconfig*.json`, `schema/**`, `core/src/gtfs_garage_core/data/gtfs-schema.json` | Viewer **and** Python: the Python package ships the built interface. |
| `src/gtfs_garage/**`, `src/gtfs_garage_gen/**`, `core/**`, `docs/GtfsGarageAPI.yaml`, `pyproject.toml` | Python. |
| Tests, other docs, CI, scripts only | Nothing. |

Where each version lives:

- **Viewer (npm):** `"version"` in `web/package.json`.
- **Python:** the same number in three places:
  - `__version__` in `src/gtfs_garage/__init__.py`
  - `__version__` in `core/src/gtfs_garage_core/__init__.py`
  - the `gtfs-garage-core[map]==` pin in `pyproject.toml`

The viewer and Python versions are numbered separately. Bump each from the
version on `main` following semver: patch for fixes and performance work, minor
for features. If `main` has already taken that number, take the next one.

To check, compare with `main`:

```bash
git fetch origin main
git diff origin/main -- web/package.json src/gtfs_garage/__init__.py core/src/gtfs_garage_core/__init__.py pyproject.toml
```

## Git and pull requests

- Commit or push only when asked to.
- Never push to `main` or rewrite its history; changes reach it through a
  reviewed pull request.
- Commit messages and pull request titles follow
  [Conventional Commits](https://www.conventionalcommits.org/).
- Do not add AI attribution to commits or pull requests: no "Generated with
  ..." lines and no co-author trailers naming an AI tool. The person
  submitting the change is its author.
- Keep pull request descriptions short: what changed in a few sentences or
  bullets, and one line on how it was tested.
- If commit signing fails, report it. Do not disable signing or other checks to
  get a commit through.

## Writing for readers

- UI text uses the GTFS reference's own terms and field names ("GeoJSON
  location", "location group", "pickup/drop-off window", `booking_type` names,
  `prior_notice_*`, `phone_number`). A plain-language explanation can go next to
  the spec term, never in place of it. Do not invent labels such as "zone".
- Phone numbers are shown as text with a copy button, not as `tel:` links: the
  viewer is for checking feeds, not for booking.
- Quality tours (`schema/guides/*.yaml`) are for readers who know transit but
  not GTFS internals; analysts refine them in the Tour Studio (`/studio`). Every
  notice has a built-in tour. Explain each file and column the first time it
  appears, say what the reader sees and why it matters to riders, and give
  concrete fixes. Check tours against the demo feeds in
  `src/gtfs_garage/data/demos/`. Tests use inline guides, not the shipped tours.

## Out of scope for now

AI-assisted fixing of feed issues is not planned yet: do not add fix or patch
features. When it is taken up, a fix will be a chain of tools that each make the
smallest change, not a free-form patch written by a model.
