### Fixed
- Send works while the connection is coming back (after the phone wakes): the message shows as sent at once, goes
  once when the connection opens, and if it does not open within 10 seconds the message is taken back and its text stays
  in the box with a short note.
- A page that was hidden for 30 seconds or more replaces its socket the moment it is shown again, instead of waiting out two
  3-second liveness probes (a send tapped then was lost).
