# Database Guide (`nimbus_backend`)

PostgreSQL schema, migrations, seeding and local reset runbook (Prisma 7, config in `prisma7.config.ts`).

**Synced through migration:** `20261228090000_search_and_points_indexes`. The source of truth is `prisma/schema.prisma` plus the SQL in `prisma/migrations/`.

## Conventions

- IDs are UUIDs (`email_codes` and `event_organizers` use composite keys). Timestamps are `timestamptz` (UTC).
- Table and column names are `snake_case`; Prisma fields are `camelCase`.
- **No database triggers.** Business rules run in the Node.js service layer.
- Events are cancelled, never deleted. Clubs and users have `deleted_at` for soft deletion.

## Entity-Relationship Diagram

```mermaid
erDiagram
  users ||--o| student_profiles : has
  users ||--o{ refresh_tokens : owns
  users ||--o{ email_codes : receives
  users ||--o{ club_memberships : joins
  clubs ||--o{ club_memberships : has
  clubs |o--o{ events : hosts
  users ||--o{ events : creates
  events ||--o{ event_organizers : has
  users ||--o{ event_organizers : organizes
  events ||--o{ qr_sessions : opens
  events ||--o{ attendance : records
  users ||--o{ attendance : marks
  qr_sessions ||--o{ attendance : "scanned in"
  users ||--o{ points_ledger : earns
  events |o--o{ points_ledger : source
  attendance |o--o{ points_ledger : awards
  points_ledger |o--o| points_ledger : reverses
  clubs ||--o{ club_leaderboard_audits : history
  users ||--o{ club_leaderboard_audits : "changed by"
  events ||--o{ event_club_rankings : ranks
  clubs ||--o{ event_club_rankings : ranked
  events ||--o{ event_feedback : receives
  users ||--o{ event_feedback : submits
```

`users` is also referenced by `qr_sessions.created_by_id` / `revoked_by_id`, `event_organizers.assigned_by_id`, `points_ledger.awarded_by_id` and `event_club_rankings.updated_by_id`.

The image `docs/erd/nimbus-erd.png` matches this schema. The Figma board is older.

## Tables

### Identity and sign-in

| Table | Columns | Rules |
| --- | --- | --- |
| `users` | `id`, `google_sub`, `email`, `password_hash`, `email_verified`, `name`, `picture_url`, `role`, `is_active`, `token_version`, `last_login_at`, `created_at`, `updated_at`, `deleted_at` | `email` and `google_sub` unique. `token_version` is raised on password reset or change, which rejects older access tokens |
| `student_profiles` | `user_id`, `roll_number`, `department`, `year_of_study`, `verification_status`, `created_at`, `updated_at` | One per user. `roll_number` unique. Year is 1 to 8 |
| `refresh_tokens` | `id`, `user_id`, `token_hash`, `expires_at`, `revoked_at`, `rotated_at`, `user_agent`, `created_at` | Only the hash is stored. `rotated_at` marks a token replaced by rotation |
| `email_codes` | `user_id`, `purpose`, `code_hash`, `expires_at`, `attempts`, `sent_at`, `window_started_at`, `sends_in_window` | Key is (`user_id`, `purpose`); purpose is `verify` or `reset`. Only an HMAC of the code is stored |

### Clubs and events

| Table | Columns | Rules |
| --- | --- | --- |
| `clubs` | `id`, `name`, `description`, `logo_url`, `tie_break_order`, `is_active`, `created_at`, `updated_at`, `deleted_at` | `name` unique, including removed clubs (re-adding one reactivates it). `tie_break_order` is the leaderboard position, starting at 0 |
| `club_logos` | `club_id`, `data`, `updated_at` | One PNG file per club, at most 128 KB. `clubs.logo_url` holds its address |
| `club_memberships` | `id`, `club_id`, `user_id`, `status`, `member_role`, `joined_at`, `left_at`, `created_at`, `updated_at` | One per club and user. `left_at` cannot be before `joined_at` |
| `events` | `id`, `title`, `type`, `description`, `venue`, `start_time`, `end_time`, `attendance_opens_at`, `attendance_closes_at`, `point_tier`, `status`, `club_id`, `created_by_id`, `published_at`, `cancelled_at`, `created_at`, `updated_at`, `poster_url` | End is after start. Attendance cannot close before it opens |
| `event_posters` | `event_id`, `large`, `small`, `updated_at` | One poster per event as two WebP files, one for the event page and one for lists. `events.poster_url` holds its address |
| `event_organizers` | `event_id`, `user_id`, `assigned_by_id`, `created_at` | Key is (`event_id`, `user_id`) |

### Attendance and points

| Table | Columns | Rules |
| --- | --- | --- |
| `qr_sessions` | `id`, `event_id`, `token_hash`, `created_by_id`, `created_at`, `expires_at`, `revoked_at`, `revoked_by_id` | `token_hash` unique. Expiry is after creation |
| `attendance` | `id`, `event_id`, `user_id`, `qr_session_id`, `device_hash`, `marked_at` | One per event and user. One per event and device when `device_hash` is present |
| `event_feedback` | `id`, `event_id`, `user_id`, `rating`, `options`, `comment`, `created_at` | One per event and user. `rating` CHECK 1 to 10. Append-only |
| `points_ledger` | `id`, `user_id`, `amount`, `reason`, `note`, `event_id`, `attendance_id`, `awarded_by_id`, `reverses_entry_id`, `idempotency_key`, `created_at` | Append-only by convention. Amount is not zero. An entry can be reversed once and cannot reverse itself. One `attendance` award per attendance record. `idempotency_key` unique |

### Leaderboard

| Table | Columns | Rules |
| --- | --- | --- |
| `club_leaderboard_audits` | `id`, `club_id`, `admin_id`, `action`, `previous_points`, `new_points`, `previous_order`, `new_order`, `note`, `created_at` | History of admin changes. The points columns and `edit_points` action are legacy |
| `event_club_rankings` | `id`, `event_id`, `club_id`, `rank`, `updated_by_id`, `created_at`, `updated_at` | **Not used by the API** (only the dev seed writes it). Club and rank are each unique per event; rank is at least 1 |

## Enums

| Enum | Values |
| --- | --- |
| `user_role` | `student`, `organizer`, `admin` |
| `event_status` | `draft`, `published`, `cancelled` |
| `event_point_tier` | `small`, `standard`, `flagship` |
| `membership_status` | `pending`, `active`, `inactive` |
| `club_member_role` | `member`, `lead` |
| `verification_status` | `unverified`, `pending`, `verified` |
| `points_reason` | `attendance`, `winner_bonus`, `correction`, `reversal`, `feedback`, `sign_in` |
| `club_leaderboard_action` | `add_club`, `remove_club`, `edit_points`, `reorder_tied` |

## Points and leaderboards

- Attendance awards 15 points. Feedback awards 10 points, once per event. The first sign-in awards 10 points, once per account. Winner bonuses depend on `point_tier` (pool / solo cap): small 60 / 45, standard 120 / 90, flagship 180 / 135.
- A student's total is the sum of their `points_ledger` rows. Corrections are new rows, never edits.
- There is one overall **club** leaderboard, ordered by admins through `clubs.tie_break_order`. Clubs have no points.
- The student leaderboard (`GET /api/v1/leaderboards/students`) ranks active `STUDENT` and `ORGANIZER` users by their net `points_ledger` sum (admins excluded).

## Access control

Admin actions are checked against `users.role`, not against an email address. Public sign-up always creates a `student` and refuses `ADMIN_EMAIL` and `POINTS_ADMIN_EMAIL`, so set them before opening sign-up.

Create the real admin (or reset its password) with:

```bash
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='12+ characters' npm run seed:admin
```

## Migrations

1. `20261219074415_init_nimbus_schema`: initial tables, enums, constraints
2. `20261221160000_attendance_points_and_device_guard`: event points (later replaced) and one-device-per-event guard
3. `20261222125226_email_auth_and_event_club_rankings`: `password_hash`, optional `google_sub`, student-only ledger, `event_club_rankings`
4. `20261222150000_seniors_point_system`: `point_tier` replaces `events.points`; `manual_award` renamed to `winner_bonus`
5. `20261222160000_club_leaderboard_admin`: `clubs.tie_break_order`, `club_leaderboard_audits`
6. `20261223120000_email_codes_and_token_rotation`: `email_codes`, `refresh_tokens.rotated_at`; ends sessions of unverified accounts
7. `20261223190000_add_user_token_version`: `users.token_version`
8. `20261225173000_add_event_feedback`: `event_feedback` table with rating check (1..10) and unique `(event_id, user_id)`
9. `20261227100000_feedback_points`: `feedback` value in `points_reason`
10. `20261227110000_sign_in_points`: `sign_in` value in `points_reason`
11. `20261227110100_sign_in_points_for_existing_users`: the same points for accounts that signed in before
12. `20261228090000_search_and_points_indexes`: extension `pg_trgm` with search indexes on names, emails, roll numbers and event texts; `points_ledger(event_id, reason)` replaces the index on `event_id`

> Never edit an applied migration. Create a new one with `npx prisma migrate dev --name <change>` (add `--create-only` when you need raw SQL constraints).

## Local development

Set `DATABASE_URL` and `SEED_PASSWORD` (12+ characters) in `.env`, then run from the repo root:

```bash
npx prisma migrate deploy   # apply migrations
npx prisma generate         # build the client in src/generated/prisma
npm run db:seed             # safe to run repeatedly; refuses when NODE_ENV=production
npx prisma migrate status   # check what is applied
npm run db:reset            # WIPES the database, re-applies migrations and seeds
```

`node prisma/seed.events.js` adds sample draft, cancelled, completed, live and upcoming events.

### Seeded accounts (`prisma/seed.js`)

| Role | Email | Notes |
| --- | --- | --- |
| `ADMIN` | `$POINTS_ADMIN_EMAIL` (default `admin@nimbus.local`) | Dev admin |
| `ORGANIZER` | `organizer@nimbus.local` | Lead of Robotics Club; organizes the seeded event |
| `STUDENT` | `student1@nimbus.local` | Verified profile (`24BCE001`, CSE), 60 points |
| `STUDENT` | `student2@nimbus.local` | Pending profile (`24BEC014`, ECE), 40 points |

It also adds 3 clubs, the published event `Nimbus Flagship Hackathon` and 3 `event_club_rankings` rows.

## Troubleshooting

- **Drift or "modified migration" error:** run `npm run db:reset` on your local development database only.
