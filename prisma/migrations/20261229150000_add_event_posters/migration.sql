-- AlterTable
ALTER TABLE "events" ADD COLUMN "poster_url" TEXT;

-- CreateTable
CREATE TABLE "event_posters" (
    "event_id" UUID NOT NULL,
    "large" BYTEA NOT NULL,
    "small" BYTEA NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "event_posters_pkey" PRIMARY KEY ("event_id")
);

-- AddForeignKey
ALTER TABLE "event_posters" ADD CONSTRAINT "event_posters_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;
