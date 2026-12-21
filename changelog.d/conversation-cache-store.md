### Changed
- Chat keeps each opened pane's newest conversation page in IndexedDB (20 panes, 48 MB, least
  recently written first out), per machine, pane, page size and herdr lifetime. A reloaded page, or
  a phone browser that dropped the tab, paints the stored conversation at once with a "Refreshing…"
  line, and the first read sends the stored ETag, so an unchanged conversation costs a bodyless
  304. A pane under another herdr lifetime or conversation is never shown from the store.
- A cached conversation now survives a `session-changed` frame: any tab opened or closed on the PC
  no longer drops every pane's cached page; only the pane's own session or herdr lifetime changing
  does.
