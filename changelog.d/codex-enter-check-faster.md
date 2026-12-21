### Fixed
- Sending a Chat message to Codex on Windows answers about 400 ms sooner. Ovis now looks at Codex's box every 100 ms after
  the Enter and answers as soon as it has seen the box hold the message and then empty, or a turn start. A box that was
  never seen holding the message proves nothing (the paste may not be on screen yet), so it still waits out the 500 ms
  window and presses Enter again if the message then shows.
