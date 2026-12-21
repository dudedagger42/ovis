### Fixed
- A long Chat message to Codex on Windows is no longer left unsent in Codex's input box. Codex can swallow the Enter that
  follows a long paste (its box then shows `[Pasted Content N chars]`); Ovis now reads the box after the Enter and, while
  it still holds this message, presses Enter again (up to three times, on Windows). If the box still holds it, the send answers "not
  sent: the message is in the terminal's input line" and the chat draft stays where it is, instead of being cleared.
  A box holding anything else, or one of Codex's own screens, never gets an extra Enter.
