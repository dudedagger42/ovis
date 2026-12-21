### Added
- The sidebar Agents list renames an agent: Rename… in the row menu (right-click, the ⋯ button, or
  long-press on a phone), or double-click on the row. It sets the pane's name, which shows at once
  and keeps after a reload; an empty name restores the default. A herdr-core PC that a Herdr app
  arranges (where tabs and splits stay the app's) now names panes too, as a label of their own; a PC
  that does not say so keeps the menu as before.
- Where Ovis serves a Codex through its app server (`OVIS_CODEX_APP_SERVER`, off by default),
  renaming its pane also names its conversation (Codex's own thread name), best effort and never
  typed into the terminal. Claude Code keeps its own title. hc has no terminal rename, so the Herdr
  app and TUI keep showing the name the terminal was started with.
