### Changed
- Chat keeps each opened pane's newest conversation page in IndexedDB (20 panes, 48 MB, least
  recently written first out), per machine, pane, page size and herdr lifetime. A reloaded page, or
  a phone browser that dropped the tab, paints the stored conversation at once with a "Refreshing…"
  line, and the first read sends the stored ETag, so an unchanged conversation costs a bodyless
  304. A pane under another herdr lifetime or conversation is never shown from the store, and one
  whose PC reports no herdr lifetime is neither stored nor restored. A page first read while the
  PC's panes are moving is not stored until the move settles. An update that changes the stored
  format drops the older pages instead of painting them.
- A cached conversation now survives a `session-changed` frame: any tab opened or closed on the PC
  no longer drops every pane's cached page; only the pane's own session or herdr lifetime changing
  does.
- The stored conversations are erased when the browser's sign-in ends or another one replaces it:
  sign-out, sign-out of every device, this device's removal and account deletion, whether done here,
  in another open tab, or on another device once this browser learns of it. A token refresh keeps
  them, as does using Ovis without an account. A load or read begun before the erase puts nothing
  back.
- A stuck "Refreshing…" clears on a failed read, a pane change or a lost connection; a page shown
  while the PC's panes are moving is labelled; a browser that never opens the store costs only the
  warm start.
