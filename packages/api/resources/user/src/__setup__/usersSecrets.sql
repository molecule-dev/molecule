CREATE TABLE IF NOT EXISTS "usersSecrets" (
  "id" uuid UNIQUE PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "passwordHash" text,
  "passwordResetToken" text,
  "passwordResetTokenAt" timestamptz,
  "pendingTwoFactorSecret" text,
  "twoFactorSecret" text,
  "lastTwoFactorTimeStep" integer
);
