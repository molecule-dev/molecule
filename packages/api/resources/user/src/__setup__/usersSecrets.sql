CREATE TABLE IF NOT EXISTS "usersSecrets" (
  "id" uuid PRIMARY KEY NOT NULL,
  "passwordHash" text,
  "passwordResetToken" text,
  "passwordResetTokenAt" timestamptz,
  "pendingTwoFactorSecret" text,
  "twoFactorSecret" text,
  "lastTwoFactorTimeStep" integer,
  "twoFactorRecoveryCodes" text
);
CREATE UNIQUE INDEX IF NOT EXISTS "usersSecrets_password_reset_token_unique" ON "usersSecrets" ("passwordResetToken");
