### Fixed
- A chat message is no longer typed into the shell an exited agent left behind, where it could run
  as a command, unless you say so. Ovis keeps your text and says no agent is running. If you meant it
  for the shell, press Send to the shell: that pane then takes your messages until an agent starts
  there or you reload.

### Changed
- Where Ovis cannot confirm a running agent (some agents, or one behind ssh, tmux or a wrapper), a
  message is now held back. Send anyway sends it, and later ones to that agent, without the check: if
  the agent has exited, the text reaches the shell.
- To chat with a plain shell on purpose, pick Chat for a pane where no agent has run and it sends as
  before. Otherwise press Send to the shell.
- On a PC that needs an update, a chat message to a pane with no agent is held back; press Send to
  the shell to send it. In OpenCode, a message with an @ mention is not checked over a running agent,
  so that @skills still attach.
