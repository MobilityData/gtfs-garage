"""Tools that run over a feed and write files of their own: gtfs-validator now,
gtfs-diff-engine later.

Each tool keeps its runs in the feed's workspace slot (`runs.RunStore`) with a
`manifest.json` shaped like gtfs-validator-api's, so a run made here and one
made by an API read the same way. Anything a tool downloads goes through
`download.fetch_verified`, which refuses a file whose SHA-256 is not the one
published for it.
"""
