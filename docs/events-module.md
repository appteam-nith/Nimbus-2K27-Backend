# Member 5 — Events Listing, Timeline & Details

Read-only API for the Flutter **Events** home tab (`src/routes/events.routes.js`, `src/controllers/events.controller.js`, `src/services/events.service.js`, `src/validators/events.validator.js`).

## Endpoints

### 1. `GET /api/v1/events`
Returns a chronological, cursor-paginated timeline of student-visible events (`PUBLISHED` and `CANCELLED`). `DRAFT` events are never returned.

#### Query Parameters
| Param | Type | Default | Rules |
|---|---|---|---|
| `status` | string | `all` | `all`, `upcoming`, `active`, `completed`, `cancelled` (`draft` is rejected with `400`) |
| `includeCancelled` | `"true" \| "false"` | `"true"` | Controls whether `CANCELLED` events appear when `status=all` |
| `clubId` | UUID | — | Filter by organizing club |
| `type` | string | — | Case-insensitive event `type` filter (max 60 chars) |
| `search` / `q` | string | — | Case-insensitive search across `title`, `description`, `venue` (max 100 chars) |
| `from` | ISO-8601 | — | Lower bound (inclusive) on `startTime` |
| `to` | ISO-8601 | — | Upper bound (inclusive) on `startTime` (`from <= to`) |
| `sort` | `"asc" \| "desc"` | `"asc"` | Chronological order by `(startTime, id)` |
| `limit` | integer | `20` | `1..50` |
| `cursor` | string | — | Opaque `base64url` cursor returned by `pagination.nextCursor` |

#### Response (`200 OK`)
```json
{
  "success": true,
  "data": {
    "serverTime": "2026-12-21T10:00:00.000Z",
    "items": [
      {
        "id": "11111111-1111-4111-8111-111111111111",
        "title": "Hackathon Kickoff",
        "type": "competition",
        "description": "Opening ceremony and team check-in",
        "venue": "Main Auditorium",
        "startTime": "2026-12-21T09:30:00.000Z",
        "endTime": "2026-12-21T11:30:00.000Z",
        "status": "published",
        "displayStatus": "active",
        "publishedAt": "2026-12-19T08:00:00.000Z",
        "cancelledAt": null,
        "club": {
          "id": "33333333-3333-4333-8333-333333333333",
          "name": "ACM Student Chapter",
          "logoUrl": "https://example.com/acm.png"
        },
        "attendance": {
          "opensAt": "2026-12-21T09:30:00.000Z",
          "closesAt": "2026-12-21T11:30:00.000Z",
          "isWindowOpen": true,
          "hasActiveQrSession": true,
          "hasMarked": false,
          "markedAt": null,
          "canMarkAttendance": true,
          "unavailableReason": null
        }
      }
    ],
    "pagination": {
      "limit": 20,
      "hasMore": false,
      "nextCursor": null
    }
  }
}
```

### 2. `GET /api/v1/events/:id`
Returns full details for a single `PUBLISHED` or `CANCELLED` event.

- `:id` must be a valid UUID (`400` otherwise).
- Returns `404 { "success": false, "message": "Event not found" }` if missing or `DRAFT`.

#### Response (`200 OK`)
```json
{
  "success": true,
  "data": {
    "serverTime": "2026-12-21T10:00:00.000Z",
    "event": { "...": "same event shape as items[]" }
  }
}
```

## Display Status & Attendance CTA Rules
All time comparisons run on **server UTC time** (`now`), never device-local time. All timestamps are returned as ISO-8601 UTC strings for Flutter to format locally.

- `displayStatus`:
  - `cancelled` when `status === "CANCELLED"`
  - `upcoming` when `status === "PUBLISHED"` and `now < startTime`
  - `active` when `status === "PUBLISHED"` and `startTime <= now <= endTime`
  - `completed` when `status === "PUBLISHED"` and `now > endTime`
- `attendance`:
  - `opensAt` defaults to `startTime` when `attendanceOpensAt` is `null`; `closesAt` defaults to `endTime` when `attendanceClosesAt` is `null`.
  - `hasMarked` is `true`/`false` when `req.user.id` is set by Member 3's auth middleware, or `null` when unauthenticated.
  - `canMarkAttendance` is `true` only when `status === "PUBLISHED"`, `hasMarked !== true`, and `opensAt <= now <= closesAt`.
  - `unavailableReason` is one of: `EVENT_CANCELLED`, `ATTENDANCE_NOT_OPEN_YET`, `ATTENDANCE_CLOSED`, `ALREADY_MARKED`, or `null`.
  - **Security note**: Showing the CTA in Flutter is purely UX; Member 7's attendance endpoint remains authoritative on scan/submission.

## Error Cases
- `400 Bad Request`: Invalid UUID (`:id`, `clubId`), invalid `status` (including `draft`), invalid `limit`, invalid `sort`, malformed `cursor`, invalid `from`/`to` dates or `from > to`.
- `404 Not Found`: Missing event or `DRAFT` event on `GET /api/v1/events/:id`.

## Local Verification
1. Install dependencies and generate Prisma Client:
   - `npm install`
   - `npx prisma generate`
2. Run unit tests (works without a live database):
   - `npm test`
3. Optional local seed (requires `DATABASE_URL` and migrated DB):
   - `node prisma/seed.events.js`
