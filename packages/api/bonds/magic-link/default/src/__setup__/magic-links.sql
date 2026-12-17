CREATE TABLE IF NOT EXISTS magic_links (
  id UUID PRIMARY KEY NOT NULL,
  token_hash VARCHAR(64) NOT NULL UNIQUE,
  email VARCHAR(254) NOT NULL,
  user_id VARCHAR(255),
  redirect_to TEXT,
  metadata TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_magic_links_email ON magic_links (email);
CREATE INDEX IF NOT EXISTS idx_magic_links_expires_at ON magic_links (expires_at);
