-- Replace arbitrary event.points / manual_award with the Club Event & Workshop Point System (zero DB triggers)

CREATE TYPE "event_point_tier" AS ENUM ('small', 'standard', 'flagship');

ALTER TYPE "points_reason" RENAME VALUE 'manual_award' TO 'winner_bonus';

ALTER TABLE "events"
  DROP CONSTRAINT IF EXISTS "events_points_nonnegative_chk";

ALTER TABLE "events"
  DROP COLUMN IF EXISTS "points",
  ADD COLUMN "point_tier" "event_point_tier" NOT NULL DEFAULT 'standard';
