### Fixed
- Sending to Claude Code no longer stops with "Not confirmed" or needs a second Send when a line of
  the message ends in a space, when a word ends exactly at the edge of Claude's input box, or when
  Claude is still drawing the message. Ovis still holds back Enter if the box holds any other words.
