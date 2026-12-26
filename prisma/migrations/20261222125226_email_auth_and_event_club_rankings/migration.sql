/*
  Warnings:

  - You are about to drop the column `club_id` on the `points_ledger` table. All the data in the column will be lost.
  - Made the column `user_id` on table `points_ledger` required. This step will fail if there are existing NULL values in that column.

*/
-- DropForeignKey
ALTER TABLE "points_ledger" DROP CONSTRAINT IF EXISTS "points_ledger_club_id_fkey";

-- DropIndex
DROP INDEX "points_ledger_club_id_created_at_idx";

ALTER TABLE "points_ledger"
  DROP CONSTRAINT IF EXISTS "points_ledger_recipient_chk";

-- AlterTable
ALTER TABLE "points_ledger" DROP COLUMN "club_id",
ALTER COLUMN "user_id" SET NOT NULL;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "password_hash" TEXT,
ALTER COLUMN "google_sub" DROP NOT NULL;

-- CreateTable
CREATE TABLE "event_club_rankings" (
    "id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "club_id" UUID NOT NULL,
    "rank" INTEGER NOT NULL,
    "updated_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "event_club_rankings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "event_club_rankings_event_id_rank_idx" ON "event_club_rankings"("event_id", "rank");

-- CreateIndex
CREATE UNIQUE INDEX "event_club_rankings_event_id_club_id_key" ON "event_club_rankings"("event_id", "club_id");

-- CreateIndex
CREATE UNIQUE INDEX "event_club_rankings_event_id_rank_key" ON "event_club_rankings"("event_id", "rank");

-- AddForeignKey
ALTER TABLE "event_club_rankings" ADD CONSTRAINT "event_club_rankings_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_club_rankings" ADD CONSTRAINT "event_club_rankings_club_id_fkey" FOREIGN KEY ("club_id") REFERENCES "clubs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_club_rankings" ADD CONSTRAINT "event_club_rankings_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "event_club_rankings"
  ADD CONSTRAINT "event_club_rankings_rank_positive_chk"
  CHECK ("rank" >= 1);

