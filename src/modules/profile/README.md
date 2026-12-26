# Profile & Club Memberships Module (Member 4)

Owns the backend data behind the Flutter **Profile** tab:
- Signed-in student identity + `StudentProfile` fields
- Controlled profile updates (upsert on first update)
- Filtered club memberships
- Aggregated view combining profile, memberships, total points, and recent attendance

> **Status:** Endpoints below are **proposed contracts** pending final team & Member 10 sign-off.  
> **Hard rule:** No database triggers. All business logic lives in `profile.service.js`.

---

## Files

| File | Responsibility |
| --- | --- |
| `profile.routes.js` | Express router mounted at `/api/v1/profile`; applies `requireAuth` |
| `profile.controller.js` | HTTP request/response handling only |
| `profile.service.js` | Business rules, active/deleted checks, `$transaction` upsert, membership filtering |
| `profile.validation.js` | Local `AppError` + strict whitelist validation for PATCH body and pagination query |
| `profile.adapters.js` | Isolated bridge for Members 7 & 8 (`getTotalPointsForUser`, `getAttendanceHistoryForUser`) |
| `profile.test.js` | Vitest + Supertest integration tests against a dedicated test PostgreSQL DB |

---

## Authentication & Authorization Rule

- All `/me` endpoints derive the target user **strictly from `req.user.id`** — never from request body, query params, or URL params.
- `src/middleware/auth.middleware.js` verifies HS256 Bearer JWTs against the database (`isActive`, `deletedAt`, `tokenVersion`, and live `role`). For local development/tests, optional `x-dev-user-id` / `x-dev-user-role` headers work only when `ALLOW_DEV_AUTH_HEADERS=true` and `NODE_ENV !== "production"`. Contract:
  ```js
  req.user = { id: string /* UUID */, role: "STUDENT" | "ORGANIZER" | "ADMIN" }
  ```
- Errors:
  - `401` — unauthenticated, malformed dev header, running placeholder in production, or authenticated user ID not found in DB
  - `403` — user account is inactive (`isActive === false`) or soft-deleted (`deletedAt !== null`)

---

## Proposed Endpoints

### 1. `GET /api/v1/profile/me`

Returns the aggregated Profile tab payload for the signed-in user.

**Query params (optional, for recent attendance):**
- `limit` — integer `1..50` (default `10`)
- `cursor` — UUID of the last returned attendance row (`nextCursor`)

**200 OK (complete profile example):**
```json
{
  "success": true,
  "message": "Profile retrieved successfully",
  "data": {
    "id": "b7f5a38e-9b1f-4d8a-8c0e-6e4c1d2e3f40",
    "name": "Rohan Sharma",
    "email": "rohan@nith.ac.in",
    "emailVerified": true,
    "pictureUrl": "https://example.com/avatar.png",
    "role": "STUDENT",
    "studentProfile": {
      "rollNumber": "24BCS001",
      "department": "Computer Science",
      "yearOfStudy": 3,
      "verificationStatus": "VERIFIED",
      "createdAt": "2026-12-01T10:00:00.000Z",
      "updatedAt": "2026-12-01T10:00:00.000Z"
    },
    "isProfileComplete": true,
    "memberships": [
      {
        "id": "11111111-2222-3333-4444-555555555555",
        "status": "ACTIVE",
        "memberRole": "LEAD",
        "joinedAt": "2026-01-15T10:00:00.000Z",
        "club": {
          "id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          "name": "App Team",
          "description": "Mobile builders",
          "logoUrl": "https://example.com/appteam.png"
        }
      }
    ],
    "totalPoints": 70,
    "attendance": {
      "items": [
        {
          "id": "99999999-8888-7777-6666-555555555555",
          "markedAt": "2026-12-03T10:05:00.000Z",
          "event": {
            "id": "22222222-3333-4444-5555-666666666666",
            "title": "Flutter Workshop",
            "type": "workshop",
            "venue": "Auditorium",
            "startTime": "2026-12-03T10:00:00.000Z",
            "endTime": "2026-12-03T12:00:00.000Z",
            "status": "PUBLISHED",
            "club": {
              "id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
              "name": "App Team"
            }
          }
        }
      ],
      "nextCursor": "99999999-8888-7777-6666-555555555555"
    }
  }
}
```

**200 OK (no `StudentProfile` row yet):**
`studentProfile` is `null`, `isProfileComplete` is `false`, `memberships` is `[]`, `totalPoints` is `0`, `attendance` is `{ "items": [], "nextCursor": null }`.

**Error cases:** `400` (invalid `limit` or `cursor` / cursor not owned by user), `401`, `403`.

---

### 2. `PATCH /api/v1/profile/me`

Creates the `StudentProfile` row on first update (atomic upsert inside `prisma.$transaction`) or updates allowed student fields on an existing row.

**Allowed fields (whitelist):**
| Field | Rules (proposed) |
| --- | --- |
| `rollNumber` | string, trimmed, non-empty, max length `32`, unique (`409` on conflict). Locked once `verificationStatus` is `VERIFIED` (`409`) |
| `department` | string, trimmed, non-empty, max length `100` |
| `yearOfStudy` | integer, `1` to `6` (DB CHECK constraint currently allows `1..8`) |

**Rejected fields (`400`):** Empty body `{}`, unknown keys, and any identity/privileged field (`id`, `userId`, `email`, `emailVerified`, `name`, `pictureUrl`, `role`, `googleSub`, `verificationStatus`, `isActive`, `lastLoginAt`, `createdAt`, `updatedAt`, `deletedAt`).

**Request example:**
```json
{
  "rollNumber": "24BCS010",
  "department": "Computer Science",
  "yearOfStudy": 2
}
```

**200 OK:**
```json
{
  "success": true,
  "message": "Profile updated successfully",
  "data": {
    "id": "b7f5a38e-9b1f-4d8a-8c0e-6e4c1d2e3f40",
    "name": "Rohan Sharma",
    "email": "rohan@nith.ac.in",
    "emailVerified": true,
    "pictureUrl": "https://example.com/avatar.png",
    "role": "STUDENT",
    "studentProfile": {
      "rollNumber": "24BCS010",
      "department": "Computer Science",
      "yearOfStudy": 2,
      "verificationStatus": "UNVERIFIED",
      "createdAt": "2026-12-20T16:00:00.000Z",
      "updatedAt": "2026-12-20T16:00:00.000Z"
    },
    "isProfileComplete": true
  }
}
```

**400 Validation Error example:**
```json
{
  "success": false,
  "message": "Validation failed",
  "errors": [
    { "field": "email", "message": "Field 'email' cannot be modified" },
    { "field": "yearOfStudy", "message": "yearOfStudy must be an integer between 1 and 6" }
  ]
}
```

**409 Conflict example (duplicate `rollNumber`):**
```json
{
  "success": false,
  "message": "Roll number is already in use",
  "errors": [
    {
      "field": "rollNumber",
      "message": "This roll number is already registered to another student"
    }
  ]
}
```

---

### 3. `GET /api/v1/profile/me/memberships`

Lists the signed-in user's club memberships.

**Default visibility choice:**
- Includes `ACTIVE` and `PENDING` memberships.
- Excludes `INACTIVE` memberships.
- Excludes clubs with `isActive === false` or `deletedAt !== null`.
- Ordered by `joinedAt desc, id asc`.

**200 OK:**
```json
{
  "success": true,
  "message": "Memberships retrieved successfully",
  "data": {
    "memberships": [
      {
        "id": "11111111-2222-3333-4444-555555555555",
        "status": "ACTIVE",
        "memberRole": "LEAD",
        "joinedAt": "2026-01-15T10:00:00.000Z",
        "club": {
          "id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          "name": "App Team",
          "description": "Mobile builders",
          "logoUrl": "https://example.com/appteam.png"
        }
      }
    ]
  }
}
```

---

## Integration Bridge (`profile.adapters.js`)

Members 7 and 8 have not built their services yet, so `profile.adapters.js` exposes two isolated functions with temporary Prisma implementations:
1. `getTotalPointsForUser(userId)` — sums `PointsLedger.amount` where `userId` matches (ignores club-only ledger rows; includes negative `CORRECTION`/`REVERSAL` entries). **TODO (Member 8)** to swap.
2. `getAttendanceHistoryForUser(userId, { limit, cursor })` — reads `Attendance` joined with `Event` (and `Club`), ordered `markedAt desc, id desc`, with user-scoped cursor validation. **TODO (Member 7)** to swap.

---

## Running & Verifying Locally

1. Generate the Prisma client (gitignored):
   ```bash
   npx prisma generate
   ```
2. Create `.env.test` (gitignored) pointing to a **dedicated test database** (name must contain `test`):
   ```env
   DATABASE_URL="postgresql://postgres:postgres@localhost:5433/nimbus_test?schema=public"
   NODE_ENV="test"
   ```
3. Apply migrations to the test DB:
   ```bash
   DATABASE_URL="postgresql://postgres:postgres@localhost:5433/nimbus_test?schema=public" npx prisma migrate deploy
   ```
4. Run tests:
   ```bash
   npm run test:profile
   ```
5. Manual curl smoke check (development only, requires a valid user UUID in your dev DB):
   ```bash
   # needs ALLOW_DEV_AUTH_HEADERS=true
   curl -H "x-dev-user-id: <user-uuid>" http://localhost:3000/api/v1/profile/me
   curl -X PATCH -H "Content-Type: application/json" -H "x-dev-user-id: <user-uuid>" \
     -d '{"rollNumber":"24BCS010","department":"CSE","yearOfStudy":2}' \
     http://localhost:3000/api/v1/profile/me
   ```
