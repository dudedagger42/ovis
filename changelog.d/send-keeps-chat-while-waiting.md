### Fixed
- A chat you sent a message from no longer turns into the terminal while that message waits for the
  agent, for up to a minute, even when herdr reads no agent in the pane for longer than a few
  seconds (a slow start on a phone link or a Windows host). A further message from it still goes to
  an agent alone: with none there it is not typed into the shell.
