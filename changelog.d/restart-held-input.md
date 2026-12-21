### Fixed
- A server restart no longer hides your chat draft or sends it to Recover unsent text when the same
  herdr comes back: a page loaded while the restart's first read names no herdr keeps the box's draft
  where it was saved.
- Keys typed into the message box a moment before it lost the focus (as the connection dropped) go on
  the box's draft, not to the terminal's held input, so a restart no longer leaves a stray fragment that
  blocks every send.
- When held input stands in front of a send from Chat, the note now offers Discard held input and send,
  not a dead end. It sends exactly the draft the note named, and waits for a live connection.
- A send made before the PC names its herdr waits for the name: it goes if the stored herdr is named,
  and is refused with the text kept if another is named or none within 10 s. A draft typed while waiting
  stays, however late the herdr is named. After a timeout, Send anyway sends that one message and
  changes nothing else.
