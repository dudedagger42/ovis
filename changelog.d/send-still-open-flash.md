### Fixed
- Sending a chat message to Codex no longer flashes "A screen is still open in the terminal". The
  row Codex redraws for a moment as it takes a message was read as an open screen until the agent
  reported working. A screen over the row now shows the notice only once it has stayed up for
  about a second with the agent still at rest, so a pager, a menu or `/model` left open still does.
