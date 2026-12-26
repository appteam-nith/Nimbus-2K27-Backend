-- Add tie_break_order to clubs and club_leaderboard_audits table (zero DB triggers)

CREATE TYPE "club_leaderboard_action" AS ENUM (
  'add_club',
  'remove_club',
  'edit_points',
  'reorder_tied'
);

ALTER TABLE "clubs"
  ADD COLUMN "tie_break_order" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "club_leaderboard_audits" (
  "id" UUID NOT NULL,
  "club_id" UUID NOT NULL,
  "admin_id" UUID NOT NULL,
  "action" "club_leaderboard_action" NOT NULL,
  "previous_points" INTEGER,
  "new_points" INTEGER,
  "previous_order" INTEGER,
  "new_order" INTEGER,
  "note" TEXT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "club_leaderboard_audits_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "club_leaderboard_audits_club_id_fkey"
    FOREIGN KEY ("club_id") REFERENCES "clubs"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "club_leaderboard_audits_admin_id_fkey"
    FOREIGN KEY ("admin_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "club_leaderboard_audits_club_id_created_at_idx"
  ON "club_leaderboard_audits"("club_id", "created_at" DESC);

CREATE INDEX "club_leaderboard_audits_admin_id_created_at_idx"
  ON "club_leaderboard_audits"("admin_id", "created_at" DESC);
