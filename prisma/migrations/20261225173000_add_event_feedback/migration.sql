-- CreateTable
CREATE TABLE "event_feedback" (
    "id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "rating" INTEGER NOT NULL,
    "options" TEXT[],
    "comment" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_feedback_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "event_feedback_rating_check" CHECK ("rating" >= 1 AND "rating" <= 10)
);

-- CreateIndex
CREATE INDEX "event_feedback_user_id_idx" ON "event_feedback"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "event_feedback_event_id_user_id_key" ON "event_feedback"("event_id", "user_id");

-- AddForeignKey
ALTER TABLE "event_feedback" ADD CONSTRAINT "event_feedback_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_feedback" ADD CONSTRAINT "event_feedback_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
