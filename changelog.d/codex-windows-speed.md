### Fixed
- Codex chat on Windows no longer slows the whole interface. Finding which conversation a Codex terminal holds now runs
  off the main thread, is remembered between refreshes, and is not repeated every few seconds for a terminal that cannot be
  matched.
