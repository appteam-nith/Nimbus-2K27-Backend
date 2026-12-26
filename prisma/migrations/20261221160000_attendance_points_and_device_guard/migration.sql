-- Add event attendance points and same-device attendance guard (zero DB triggers)

ALTER TABLE "events"
  ADD COLUMN "points" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "events"
  ADD CONSTRAINT "events_points_nonnegative_chk"
  CHECK ("points" >= 0);

ALTER TABLE "attendance"
  ADD COLUMN "device_hash" TEXT;

CREATE INDEX "attendance_event_id_marked_at_idx"
  ON "attendance"("event_id", "marked_at" DESC);

-- Prevent multiple accounts from marking attendance for the same event from the same device
CREATE UNIQUE INDEX "attendance_event_id_device_hash_uniq"
  ON "attendance"("event_id", "device_hash")
  WHERE "device_hash" IS NOT NULL;
