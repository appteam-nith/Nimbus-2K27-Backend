# Nimbus 2K27 — Flutter Integration Guide

Base URL: `<host>/api/v1` (e.g., `http://10.0.2.2:3000/api/v1` on Android emulator).

All responses follow a consistent JSON envelope:

```json
// Success
{ "success": true, "data": { ... } }

// Error
{ "success": false, "code": "OPTIONAL_STABLE_CODE", "message": "Human-readable message" }
```

---

## 1. Authentication (Email Sign-In + Token Refresh)

The app signs in with Google through Firebase Auth: send the Firebase ID token from `user.getIdToken()` to `POST /auth/google` as `{ "idToken": "<firebase_id_token>" }`. It answers `503 GOOGLE_AUTH_NOT_CONFIGURED` until the backend sets `FIREBASE_PROJECT_ID`. (Without it, `GOOGLE_CLIENT_IDS` enables raw Google ID tokens instead.) Email sign-in also works. `POST /auth/check-email` with `{ "email" }` answers `{ "allowed": true | false }`: ask it right after the account chooser to refuse a wrong account before the Firebase steps.

1. **Sign up:** `POST /auth/register` with `{ "email", "password" (8-128 chars), "name" }` returns `201` and `{ "verificationRequired": true, "email" }`. There are **no tokens yet**. Show a code screen.
   Then `POST /auth/verify-email` with `{ "email", "password", "code", "name?" }` returns a session. The password and name sent here are the ones saved, so send what the user typed on the sign-up screen. `400 INVALID_CODE` means wrong or expired (60 minutes, 5 guesses). The code is **8 letters and digits**, so use a text keyboard; case does not matter. `POST /auth/resend-verification` `{ "email" }` sends another (at most once a minute, 5 an hour).
2. **Sign in:** `POST /auth/login` with `{ "email", "password" }` (add `"loginAs": "admin"` from Admin Login). `403 EMAIL_NOT_VERIFIED` means go to the code screen and resend. Only failed attempts are limited.
   **Forgot password:** `POST /auth/forgot-password` `{ "email" }`, then `POST /auth/reset-password` `{ "email", "code", "password" }`, then sign in.
   **Device token:** session responses and `reset-password` return `deviceToken`. Store it securely, keep it after logout, and send it as the `x-nimbus-device-token` header on `/auth/login`. It stops strangers' failed attempts from locking the user out. On `429` at login, offer "Reset password".
   **Change password:** `POST /auth/change-password` (signed in) `{ "currentPassword", "newPassword" }` returns a new session; store the new tokens.
3. Use `user.redirectTo` (`student_home` or `admin_dashboard`) to pick the first screen. Organizers and admins get `admin_dashboard`. `user.club` is `{ "id", "name" }` or `null`; use its `id` as `clubId` when creating an event.
4. Store `accessToken` (in memory / secure storage) and `refreshToken` (in `flutter_secure_storage`).
5. Attach `Authorization: Bearer <accessToken>` on authenticated requests.
6. **Token Refresh:** When any API returns `401` with `code: "ACCESS_TOKEN_EXPIRED"`, call:
   `POST /auth/refresh` with `{ "refreshToken": "<stored_refresh_token>" }`.
   * Save **both** the new `accessToken` and the **new** `refreshToken` (tokens rotate on every refresh; replaying an old refresh token revokes all sessions).
   * If `/auth/refresh` returns `401`, clear local tokens and navigate back to the sign-in screen.
7. **Logout:** Call `POST /auth/logout` with `{ "refreshToken": "<stored_refresh_token>" }`, then delete local tokens.

---

## 2. Tab 1 — Events & Attendance CTA

* `GET /events?status=all&limit=20` (attach `Authorization: Bearer <token>` if signed in so `attendance.hasMarked` is populated).
* Show the **Mark Attendance** button when `event.attendance.canMarkAttendance == true`.
* Display `event.pointTier` (`small` / `standard` / `flagship` — winner pools of 60 / 120 / 180, with +15 attendance, 75% solo cap, and +15 minimum winner floor).
* `event.posterUrl` is `null` or the poster of the event. Put the API address (`.../api/v1`) in front of it, and add `&size=small` in lists. It changes with every upload, so the picture can be cached for good.
* Organizers and admins set a poster with `PUT /events/:id/poster` and a JPG or PNG file as the body (`Content-Type: image/jpeg` or `image/png`, at most 5 MB, best 1080 x 1350 pixels). `DELETE` on the same path removes it. A new event needs its id first: create it, send the poster, then publish.
* Note: Showing/hiding the CTA is UX only; the backend enforces all rules on `POST /attendance/scan`.

---

## 3. Presenter Screen — Dynamic QR & Live Count

1. **Start or Resume Session:**
   * Check `GET /events/:eventId/qr-sessions/active` first on screen open.
   * If `data.active == false`, call `POST /events/:eventId/qr-sessions` to start a new session.
2. **Display & Refresh Loop:**
   * Render `data.code.payload` as a QR code (e.g. using `qr_flutter`).
   * Display `data.attendanceCount` (live total attendees) and `data.sessionAttendanceCount`.
   * Start a monotonic timer (`Stopwatch` / `Timer`) for `data.refreshInMs` ms (never use the device wall clock).
   * When the timer fires:
     * Immediately show `data.next.payload` (if non-null) so the screen never freezes during network latency.
     * Call `GET /qr-sessions/:sessionId/code` to get the fresh `code`, `next`, `refreshInMs`, and updated `attendanceCount`.
   * If `GET .../code` returns `410` (`QR_SESSION_REVOKED` or `QR_SESSION_EXPIRED`), stop polling and inform the presenter.
3. **Stop Session:** Call `POST /qr-sessions/:sessionId/revoke`.
4. **View Attendees & Points Awarded:** Call `GET /events/:eventId/attendance?limit=50&offset=0`.

---

## 4. Student Scanner — Mark Attendance

Send the scanned string and a persistent per-install/device ID:

`POST /attendance/scan`
```json
{
  "payload": "<scanned QR string>",
  "deviceId": "<persistent-device-id>",
  "eventId": "<event the student opened, optional>"
}
```
*(You can also pass `x-device-id` as an HTTP header.)*

The device ID is **required** (4-128 characters). Without it the scan returns `400 DEVICE_ID_REQUIRED`.

### Handling Scan Responses

| HTTP | `code` | Recommended Flutter UI |
|---|---|---|
| `201` | — | Show success ("Attendance marked! +`pointsAwarded` pts"). Refresh profile/leaderboard. |
| `410` | `QR_CODE_EXPIRED` | Keep camera open and prompt "Code just rotated — scan the current QR on screen". |
| `409` | `WRONG_EVENT` | Show error ("This QR code belongs to a different event"). Nothing is marked. |
| `409` | `ALREADY_MARKED` | Show confirmation ("You already marked attendance for this event"). |
| `409` | `DEVICE_ALREADY_USED` | Show error ("Another account already marked attendance from this device"). |
| `410` | `QR_SESSION_REVOKED` / `QR_SESSION_EXPIRED` | Close scanner ("Attendance session has ended"). |
| `409` | `ATTENDANCE_NOT_OPEN_YET` / `ATTENDANCE_CLOSED` / `EVENT_CANCELLED` | Close scanner and show `message`. |
| `400` | `DEVICE_ID_REQUIRED` | App bug or old version: send the device ID, or ask the user to update. |
| `400` | `INVALID_QR` | Show "Invalid QR code" and let user rescan. |
| `429` | `RATE_LIMITED` | Pause scanning for `retryAfterSeconds` seconds. |

---

## 5. Tab 2 — Club Leaderboard & My Points

* **Clubs Leaderboard:** `GET /leaderboards/clubs?limit=20&offset=0`
  * Returns `items[]` with `rank`, `id`, `name`, `description`, `logoUrl`.
  * **No club points are shown or accessible** (even to admins). Clubs are ranked strictly by admin ordering.
* **Admin Club Ranking:**
  * Add club: `POST /leaderboards/clubs` (`{ "name", "description?", "logoUrl?", "note?" }` — `initialPoints`/`points` are rejected with `400`).
  * Move club up/down or to rank: `PATCH /leaderboards/clubs/:clubId/move` (`{ "direction": "up" | "down", "steps"?: 1 }` or `{ "position": 1 }`).
  * Set full/partial order: `PUT /leaderboards/clubs/order` (`{ "orderedClubIds": ["..."], "note?" }`; `/clubs/tie-order` also aliases this).
  * Remove club: `DELETE /leaderboards/clubs/:clubId`.
  * Club picture (admin, or an organizer for the club they lead): `PUT /leaderboards/clubs/:clubId/logo` with a PNG file as the body (`Content-Type: image/png`, at most 128 KB and 512 x 512 pixels). `DELETE` on the same path removes it. An uploaded picture has a `logoUrl` that starts with `/`: put the API address (`.../api/v1`) in front of it. It changes with every upload, so the picture can be cached for good.
  * Audit history (no points): `GET /leaderboards/clubs/audit?limit=20&offset=0`.
* **Winners (organizer or admin):** `GET /points/events/:eventId/results` returns the current `winners[]`. `POST` declares them once the event has ended, `PUT` replaces them.
* **Users (admin):** `GET /admin/users?search=&role=&limit=&offset=`, `GET /admin/users/:userId/points`, `PATCH /admin/users/:userId/role` (`{ "role", "clubId"? }`, where `clubId` is the club an organizer runs events for), `PATCH /admin/users/:userId/status` (`{ "isActive" }`).
* **Reverse points (admin):** `POST /points/:entryId/reverse` for an entry with `reversible: true`.
* **My Points History (Student):** `GET /points/me?limit=20&offset=0`.
* **Students Leaderboard (signed in):** `GET /leaderboards/students?limit=20&offset=0`
  * Returns `items[]` with `rank`, `userId`, `name`, `pictureUrl`, `totalPoints`, `attendancePoints`, `winnerPoints`, `feedbackPoints`, `signInPoints`. New points of other students can show up to 15 seconds late, your own at once. The first sign-in gives 10 points, once per account.
  * `me` is your own entry, or `null` if you have no points. Also returns `pagination`.

---

## 6. Tab 3 — Profile

* `GET /profile/me` — returns identity, `studentProfile`, `isProfileComplete`, `memberships`, `totalPoints`, `attendedCount`, and `attendance` history.
* `PATCH /profile/me` — updates `rollNumber`, `department`, `yearOfStudy`.
* `DELETE /profile/me` — deletes the account for good and ends every session. Name, email, photo, roll number, feedback, club memberships and device ids are removed. Attendance and points stay without a name. The only admin gets `409`. Signing in again makes a new, empty account.

## Profile: verified roll numbers

A student who signs in with a college address such as `21bce001@nith.ac.in` gets the roll number `21BCE001` from it, already `VERIFIED`. Other addresses leave it empty.

`department` and `yearOfStudy` come from the roll number when nobody has entered them. In `25BCS024`, `25` is the year of enrollment, `B` is bachelor's (`D` is dual degree) and `CS` is the branch. The year moves up every July and is `null` once the programme is over.

When `studentProfile.verificationStatus` is `VERIFIED`, show the roll number as read-only. `PATCH /profile/me` with a different roll number returns `409` and saves nothing, including other fields in the same request.

---

## 7. Event Feedback & CSV Export

* **Pending feedback:** `GET /feedback/pending` (signed in) returns `{ "items": [{ "eventId", "title", "endTime" }] }` for ended published events the student attended with no feedback yet (newest ended first).
* **Submit feedback:** `POST /events/:eventId/feedback` with `{ "rating": 1..10, "options"?: [...], "comment"?: "<=500 chars" }` returns `201` with `{ "id", "eventId", "submittedAt", "pointsAwarded" }`. The student gets 10 points, once per event. Only someone who checked in can submit (`403 NOT_ATTENDED`). Errors always include `code` (`INVALID_FEEDBACK`, `NOT_ATTENDED`, `EVENT_NOT_FOUND`, `EVENT_NOT_ENDED`, `EVENT_CANCELLED`, `FEEDBACK_ALREADY_SUBMITTED`, `RATE_LIMITED`).
* **Export CSV (organizer / admin):** `GET /events/:eventId/attendance/export` returns `text/csv` with columns `name,email,roll_number,department,year_of_study,marked_at,points,rating,feedback_options,comment` (`marked_at` in IST, `feedback_options` joined with `;`, formulas escaped with `'`).
* **END EVENT:** Updating `endTime` to the current time on an ongoing published event via `PATCH /events/:id` is allowed (5-minute tolerance for clock/network latency) and revokes live QR sessions.
* **Clubs:** an organizer creates events only for a club they lead (`403 NOT_YOUR_CLUB`), an admin for any club. An organizer with no club gets `403 NO_CLUB`; the app team links them on the user's page. Without `clubId`, an organizer of one club gets that club.
* **Managed events:** each item of `GET /events/manage` has `attendanceCount` and `club`. Without parameters it returns the newest 500 by start time. With `?limit=1..50` it comes in pages: send `pagination.nextCursor` back as `cursor`.
* **Attendee list:** `summary.totalPointsAwarded` comes with the first page only (`offset=0`) and is `null` on the others.
* **Results:** `POST` and `PUT /points/events/:eventId/results` answer `409 EVENT_NOT_ENDED` until the event has ended, and `409 WINNER_NOT_CHECKED_IN` when a winner did not check in. The message names them.
