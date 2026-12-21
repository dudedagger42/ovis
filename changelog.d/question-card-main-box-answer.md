### Fixed
- While a question is open, a message sent from the message box answers it, Codex's queued questions
  too (it used to go to Codex as a new message, which replaced the queued question in the terminal
  and made the card report "The question on screen changed"). A word that names an option waits for
  the card's Confirm, but picks typed for a multi-select question are sent without one; other text
  is the own-answer row; a question with no typed-answer row refuses the text plainly and keeps it;
  a Confirm within 400 ms of the pick is ignored; a message already in the box when a question
  appears is not sent as its answer on the first Send, even if it was edited since; images cannot go
  in an answer and stay in the box.
- A typed answer is no longer dropped when the question changed before it was sent: it stays in the
  card's box (with Retry), and moves on to the next question card with the old question named beside
  it. It never goes to a later card or an approval: where no question can take it, it moves to the
  message box.
