-- CreateTable
CREATE TABLE "club_logos" (
    "club_id" UUID NOT NULL,
    "data" BYTEA NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "club_logos_pkey" PRIMARY KEY ("club_id")
);

-- AddForeignKey
ALTER TABLE "club_logos" ADD CONSTRAINT "club_logos_club_id_fkey" FOREIGN KEY ("club_id") REFERENCES "clubs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
