CREATE TABLE IF NOT EXISTS email_verifications (
  id VARCHAR(36) PRIMARY KEY NOT NULL,
  user_id VARCHAR(255) NOT NULL,
  email VARCHAR(320) NOT NULL,
  purpose VARCHAR(32) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT,
  superseded_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_email_verifications_user_id_purpose ON email_verifications (user_id, purpose);
CREATE INDEX IF NOT EXISTS idx_email_verifications_expires_at ON email_verifications (expires_at);
