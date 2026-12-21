### Fixed
- A Claude Code send no longer calls the input box a draft on a single unverified read. When the box
  shows text but its colours could not be confirmed (a colour frame not in yet after a restart or a
  pane switch, or Claude's grey placeholder or suggestion), Ovis reads it again, twice, 150 ms apart
  before refusing, so the first Send is not refused for text that was never typed.
