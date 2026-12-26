-- Accounts that signed in before this change get the same points. It is a separate
-- migration because a new enum value can only be used after it is committed.
INSERT INTO "points_ledger" ("id", "user_id", "amount", "reason", "note", "idempotency_key")
SELECT gen_random_uuid(), "id", 10, 'sign_in', 'First sign-in', 'sign-in:' || "id"
FROM "users"
WHERE "last_login_at" IS NOT NULL AND "deleted_at" IS NULL
ON CONFLICT ("idempotency_key") DO NOTHING;
