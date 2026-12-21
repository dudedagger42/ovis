### Fixed
- Sending to Claude Code when its terminal input box already holds exactly your chat message (left
  there by an earlier send whose Enter did not land) now presses Enter once. Chat no longer says
  "Not sent: ... may not be empty" or offers Send anyway for text it would only have typed a second
  time. A box holding anything else is still refused, as are slash commands and a message that ends
  in an `@file` mention or a backslash.
