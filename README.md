# DG CALL

Dialer for iPhone. Upload a CSV or Excel call list, tap CALL, and the number goes to the iPhone's dial pad (you tap Call). After each call, tap VOICEMAIL / CALLBACK / INTERESTED / NOT INTERESTED: the result is saved and the next number is sent to the dial pad.

- Data (lists, position, results) is saved on the phone in the browser. Use the download buttons as a backup.
- Render: Build `npm install`, Start `npm start`.

## Access tokens (admin)

- Every user needs an access token to open the dialer. One token works in **one browser at a time** (30-minute rolling lock, kept alive by a heartbeat every 30 s).
- Admin page: **/admin** — log in with `ADMIN_SECRET`, generate a token per user, copy the token / invite link, Enable / Disable, Unlock Device.
- Render environment variables:
  - The admin password is built in (stored only as a scrypt hash in server.js). `ADMIN_SECRET`, if set, replaces it.
  - `DATABASE_URL` — a Render PostgreSQL database (Internal Database URL). The `dialer_tokens` table is created automatically. Without it the tokens go to a local `tokens.json` that Render wipes on every deploy (local development only).
