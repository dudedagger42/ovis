### Fixed
- The first message sent to a working Claude Code right after an Ovis restart (or a pane switch) no
  longer stops with "Check the terminal before sending again." Ovis now confirms its own paste from
  the box's text when the box's colours have not come in yet, and presses Enter.
- If a send's paste does go into Claude Code's box but its Enter is held back, chat now says so and
  offers Send it and Take it back, just as an immediate send does. A second Send of the same message
  to Claude Code, or of the same one-line message to Codex, presses Enter on the text already in the
  box. It no longer refuses that text as a draft, and it never types the message a second time. Not
  retried this way: a Claude Code slash command, and a message ending in an `@file` mention or a
  backslash.
