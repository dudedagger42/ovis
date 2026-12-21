### Fixed
- Send works while the connection is coming back (after the phone wakes): the message shows as sent
  at once, goes once when the connection opens, and if it does not open within 10 seconds the
  message is taken back and its text stays in the box with a short note. From an agent's chat it
  goes to an agent alone, so it is not typed into the shell of an agent that exited meanwhile. A PC
  that does not name its terminals asks you to send again.
- A page that was hidden for 30 seconds or more replaces its socket the moment it is shown again,
  instead of waiting out two 3-second liveness probes (a send tapped then was lost).
