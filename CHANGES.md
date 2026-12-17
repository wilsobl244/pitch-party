# Lumpia Fart — polish pass

## How to run (unchanged)

```
cd server
npm install        # only needed if node_modules is missing
npm start          # needs DATABASE_URL (and DATABASE_SSL) in server/.env
```

Open http://localhost:3000. Health check: `/healthz`.

## Files

| File | What it is |
|---|---|
| `server/server.js` | Game server (rewritten, same Socket.IO event names) |
| `server/decks.js` | **NEW** — all Jobs / Traits / Twists cards. Edit this to add cards. |
| `server/chat.js` | Chat server (crash-proofed, 200-char limit) |
| `server/auth.js` | Accounts (fixed broken character in an error message; up to 4 devices stay logged in) |
| `server/public/index.html` | New page structure |
| `server/public/styles.css` | Replaces `game-ui.css`, `auth-ui.css`, `chat-ui.css` |
| `server/public/app.js` | Replaces `auth-ui.js`, `account-ui.js` and the inline game script |
| `server/public/chat-ui.js` | Rewritten chat UI |
| `server/public/fonts/` | Self-hosted Fredoka + Nunito (no Google Fonts dependency) |
| `server/public/images/logo.webp` / `logo.png` | Trimmed logo (38 KB instead of 867 KB) |

## Server fixes

- **Crash fix:** any malformed message (e.g. `assignTwist` with an empty payload, which anyone could send without logging in) used to kill the whole Node process. Every handler is now wrapped so bad input can't take the server down.
- One shared "player removed" path for leave / timeout / logout that never leaves a game stuck:
  - interviewer leaves → round restarts with the next player interviewing
  - candidate leaves while everyone else is locked in → interviews start
  - person on stage leaves → next candidate goes up
  - fewer than 2 players → everyone returns to the lobby
- Interviewer now rotates in seat order (fair), instead of random.
- Logging out while in a room actually removes you (used to leave a ghost player).
- Opening the game in a second tab moves your seat there and tells the old tab.
- Host can end the game and return everyone to the lobby; after a match the host picks "Play again" or "Back to lobby" (other players no longer see a Play Again button that did nothing).
- Private-room passcodes are case-insensitive; wrong/missing passcode prompts for it.
- Player names are no longer HTML-mangled (`<` used to show as `&lt;`); the client renders all text safely.
- Removed debug logging.

## Client

- New responsive design for phones, tablets and desktop, keeping the orange cartoon look of the logo.
- Chat: docked in the sidebar on desktop; floating button with unread badge that opens a full-height sheet on phones (stays above the keyboard) or a side drawer on tablets. Your own messages now show as "You" (they never did before). Fixed the hidden placeholder and the 300 vs 180 character mismatch.
- Every phase explains whose turn it is; round progress stepper; live "who's locked in" chips; résumé reveal animations; HIRED stamp; confetti; match-over screen with final standings.
- Toasts and in-page dialogs instead of browser `alert()` / `confirm()`.
- Invite link (`/?room=CODE`) with copy/share buttons; your name and picture are remembered.
- Refreshing or losing connection mid-game puts you right back in your seat (within 90 seconds).

## Tomato throwing 🍅

- During interviews, everyone **except the person on stage** can throw tomatoes at the résumé (interviewer included).
- Tap/click the résumé to aim, or press the tomato button (bottom-left) for a random spot.
- The tomato flies in, splats with the thrower's name, wobbles the résumé, then drips and fades after about 2 seconds. Everyone in the room sees it.
- 4-second cooldown per player, enforced by the server (spamming, refreshing or hacking the page can't get around it). The button shows a countdown.
- Files: `server/public/tomatoes.js` (new), tomato images in `server/public/images/` (`tomato1.webp`, `tomatoThrown.webp`, `tomatoSplat.webp`), styles at the "tomatoes" section of `styles.css`, the `throwTomato` handler in `server.js`.
- To change the cooldown: `TOMATO_COOLDOWN_MS` in `server.js`. To change how long splats stay: `SPLAT_VISIBLE_MS` in `tomatoes.js`.
