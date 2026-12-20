### Fixed
- Ovis now starts Claude Code, and reads its model list, when Claude is the native install in
  `.local/bin` and that folder is not on the PATH of the panes' shells (Windows): it falls back to
  that file instead of failing with "The term 'claude' is not recognized". A `claude` found on the
  PATH is still the one that runs, and Claude counts as installed in the New session list.
