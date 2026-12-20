### Fixed
- On Windows, the chat view of a Codex pane shows its conversation again. Codex 0.179 runs the conversation in an
  app server beside its terminal, which is what holds the transcript open, so Ovis looked at the wrong process and
  found nothing. Ovis now also asks that pane's own app server, and still shows nothing when another Codex terminal
  could share it.
