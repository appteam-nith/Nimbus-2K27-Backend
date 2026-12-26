-- Email verification / password reset codes (hashed), one live code per user and purpose.
CREATE TABLE "email_codes" (
    "user_id" UUID NOT NULL,
    "purpose" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sent_at" TIMESTAMPTZ(3) NOT NULL,
    "window_started_at" TIMESTAMPTZ(3) NOT NULL,
    "sends_in_window" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "email_codes_pkey" PRIMARY KEY ("user_id", "purpose"),
    CONSTRAINT "email_codes_purpose_chk" CHECK ("purpose" IN ('verify', 'reset'))
);
ALTER TABLE "email_codes" ADD CONSTRAINT "email_codes_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Set only when a refresh token is replaced by rotation, so that replaying a
-- logged-out token is not treated as theft.
ALTER TABLE "refresh_tokens" ADD COLUMN "rotated_at" TIMESTAMPTZ(3);

-- Sessions of accounts that never proved their email address are ended.
UPDATE "refresh_tokens" SET "revoked_at" = now()
 WHERE "revoked_at" IS NULL
   AND "user_id" IN (SELECT "id" FROM "users" WHERE "email_verified" = false);
