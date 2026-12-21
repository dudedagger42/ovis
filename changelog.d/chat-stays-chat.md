### Fixed
- A chat opened from a link or an alert stays a chat: it no longer turns into the terminal when
  the link ends, the pane list refreshes, or herdr reads no agent in the pane for a moment (as it can
  while Codex starts a turn), which also hid the message box and its draft. While herdr reads no
  agent in a chat kept that way, a message sent from it goes to an agent alone: with none there it
  is not typed into the shell.
- A herdr that names no lifetime for one read (a server restart, a slow identity check) no longer empties the message box or
  switches the chat to the terminal when the same herdr is named again: the draft and the view stay. If another herdr is
  named, the unsent text still goes to Recover unsent text, and the box now says so.
