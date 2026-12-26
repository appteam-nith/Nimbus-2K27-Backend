# Dynamic QR Code (rotating presenter code with grace period)

Backend for the presenter screen's continuously refreshing QR code and for verifying scans against it
(`src/utils/qrToken.js`, `src/services/qr.service.js`, `src/services/qrScan.service.js`,
`src/controllers/qr.controller.js`, `src/routes/qr.routes.js`).

This touches Member 06 (QR session creation / revocation) and Member 07 (scan verification). The
endpoint names and the numbers below are **proposals for the team to agree**, not final contracts.

## How it works

One `qr_sessions` row = one presenter session (lasts until attendance closes). The code on screen
changes every `QR_ROTATION_SECONDS`, **without a database write per rotation**:

```
sessionKey = HMAC-SHA256(QR_SIGNING_SECRET, "session-key:" + sessionId)     (derived, never stored)
counter    = floor(serverNowMs / rotationMs)
payload    = "v1." + sessionId + "." + counter + "." + mac
mac        = first 16 bytes of HMAC-SHA256(sessionKey, "v1.<sessionId>.<counter>"), base64url
```

`qr_sessions.token_hash` stores `SHA-256(sessionKey)`, a one-way fingerprint, so a database leak does not
expose a usable key. The payload is ~71 characters, small enough for an easy-to-scan QR.

### Rotation and grace

```
time ──►   |-------- step N (20s) --------|-------- step N+1 --------|
screen:    [ code N                       ][ code N+1                ]
server:    [ code N accepted ... ... ... ... + grace (5s) ]
                                          [ code N+1 accepted ... ... ]
                                          ^ rotatesAt      ^ acceptedUntil (N)
```

A code is accepted while `step start <= now < step end + grace`. A student who scans the old code a
moment before it changes, and whose request arrives just after, is still accepted. Because
`grace <= rotation`, **at most two codes are valid at any instant**. All comparisons use **server
time**, including network latency (the grace is measured when the request arrives). Device clocks are
never used. Grace never outlives the session: once the session has ended or been revoked, even a code
still inside its grace window is refused.

### Configuration (`.env`)

| Variable | Default | Rules |
|---|---|---|
| `QR_SIGNING_SECRET` | none (required) | at least 32 characters, never committed. The server refuses to start without it. |
| `QR_ROTATION_SECONDS` | `20` | 5 to 300 |
| `QR_GRACE_SECONDS` | `5` | 0 up to `QR_ROTATION_SECONDS` |

Generate a secret: `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`.
The defaults (20 s / 5 s) are a starting point; confirm them with the team (QR refresh rules were an open
item in the work-distribution plan).

## Endpoints (all under `/api/v1`, all need a signed-in user via Member 3's `req.user`)

### 1. `POST /events/:eventId/qr-sessions` (organizer / admin) -> `201`
Starts a session for a `PUBLISHED` event and returns its first code. Any session still active for that
event is revoked first. The session ends at `attendanceClosesAt` (or `endTime` when null).

### 2. `GET /qr-sessions/:sessionId/code` (organizer / admin) -> `200`
What the presenter screen shows now. Poll it; see "Presenter screen loop" below.

```json
{
  "success": true,
  "data": {
    "serverTime": "2026-12-21T10:00:07.500Z",
    "session": { "id": "…", "eventId": "…", "expiresAt": "2026-12-21T11:30:00.000Z" },
    "rotationSeconds": 20,
    "graceSeconds": 5,
    "code": {
      "payload": "v1.<sessionId>.<counter>.<mac>",
      "validFrom": "2026-12-21T10:00:00.000Z",
      "rotatesAt": "2026-12-21T10:00:20.000Z",
      "acceptedUntil": "2026-12-21T10:00:25.000Z"
    },
    "next": {
      "payload": "v1.…",
      "validFrom": "2026-12-21T10:00:20.000Z",
      "rotatesAt": "2026-12-21T10:00:40.000Z",
      "acceptedUntil": "2026-12-21T10:00:45.000Z"
    },
    "refreshInMs": 12500
  }
}
```

`next` is `null` when the next step would start after the session ends. Responses carry
`Cache-Control: no-store`.

### 3. `POST /qr-sessions/:sessionId/revoke` (organizer / admin) -> `200`
Revokes immediately and records who and when. Safe to call twice (the first revocation is kept).

### 4. `POST /attendance/scan` (any signed-in student) -> `201`
Body: `{ "payload": "<scanned QR text>" }`. The student is taken from the session, **never from the body**
(a `userId` in the body is ignored).

```json
{ "success": true, "data": { "serverTime": "…", "attendance": { "id": "…", "eventId": "…", "markedAt": "…" } } }
```

Who may manage an event: an `ADMIN`, the event's creator, or an organizer assigned in `event_organizers`.

## Error responses

QR errors add a stable `code` for Flutter (other errors keep the shared `{ success, message }` shape):

```json
{ "success": false, "code": "QR_CODE_EXPIRED", "message": "This QR code has expired. Scan the code currently shown on the screen" }
```

| HTTP | `code` | When |
|---|---|---|
| 400 | `INVALID_QR` | malformed, forged, wrong signature, from the future, or unknown session (all look the same on purpose) |
| 401 | `UNAUTHENTICATED` | no signed-in user |
| 403 | `FORBIDDEN` | not an admin, creator, or assigned organizer of that event |
| 404 | `EVENT_NOT_FOUND`, `QR_SESSION_NOT_FOUND` | unknown ids |
| 409 | `EVENT_CANCELLED`, `EVENT_NOT_PUBLISHED`, `ATTENDANCE_NOT_OPEN_YET`, `ATTENDANCE_CLOSED`, `ALREADY_MARKED` | same names as `attendance.unavailableReason` in the Events API |
| 410 | `QR_CODE_EXPIRED` | the code's window **including grace** has passed (an old screenshot) |
| 410 | `QR_SESSION_REVOKED`, `QR_SESSION_EXPIRED` | session revoked or ended |
| 400 | (shared format) | invalid UUID param, missing or oversized `payload` |

Scan check order (first failure wins): integrity, code window + grace, session exists, revoked / ended,
event cancelled / unpublished, already marked, attendance window, insert. The database unique constraint
`(event_id, user_id)` is the final guard: if two scans race, the loser gets `ALREADY_MARKED`.

## Presenter screen loop (Flutter)

```
loop:
  r = GET /qr-sessions/:id/code
  show r.code.payload
  start a MONOTONIC timer for r.refreshInMs  (do not compare against the device wall clock)
  on timer:
     if r.next exists and the request is still in flight / failed: show r.next.payload meanwhile
     fetch again immediately
  on failure: keep showing the current code, retry with 1s, 2s, 4s backoff (max 5s)
  on 410 (revoked / ended): stop and tell the presenter
```

Why use `refreshInMs` and not the device clock: the server decides when a step ends, so a presenter tablet
with a wrong clock still stays in sync. Show `next` only after the countdown reaches zero: the server
rejects a code before its `validFrom`.

## Scanner screen (Flutter)

Send the scanned text as `payload`. On `QR_CODE_EXPIRED` keep the camera open and let the student scan again
(the screen has already changed); on `ALREADY_MARKED` show success-style feedback; the rest are terminal.

## Hooks for other members

- **Points (Member 08):** `createQrScanService({ onAttendanceRecorded })` runs inside the same
  `prisma.$transaction` as the attendance insert, so attendance and points succeed or fail together. No
  points are awarded by this module; the policy is Member 08's decision.
- **Auth (Member 03):** the routes expect `req.user = { id, role }`. Attach `requireAuth` in
  `qr.routes.js` where the TODO is.

## Known limits and decisions to confirm

- **Screenshots can be shared within the window.** A code is valid for at most `rotation + grace`
  (default 25 s), which is what rotation buys. It cannot stop a friend scanning a photo sent in that time;
  that would need location or per-device checks, which are out of scope.
- **Revocation is not instant by one millisecond:** a scan already past the revoked check when the organizer
  revokes can still complete. Scans that start after the revoke commits are refused.
- **Changing `QR_SIGNING_SECRET` invalidates all live sessions** (their codes stop verifying). Start new
  sessions after a rotation. Changing the rotation or grace seconds while an event is live makes the codes on
  screen wrong for up to one step until the screen refreshes.
- **Several simultaneous starts can briefly leave two active sessions** (the API revokes the previous one,
  but there is no database lock). Both are valid and harmless; each scan is checked on its own.
- **Rate limiting** is Member 01's shared middleware. Add it to `POST /attendance/scan` and the presenter
  `GET .../code` when it exists.
- No schema change is needed. `qr_sessions` is used as is.

## Local verification

1. `npm install`, then `npx prisma generate`.
2. Set `QR_SIGNING_SECRET` in `.env` (see `.env.example`).
3. `npm test` runs the unit tests (no database needed), including the rotation / grace boundary cases.
4. To try it end to end you need Member 03's auth in place so `req.user` is set.
