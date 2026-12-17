CREATE TABLE IF NOT EXISTS short_links (
  id UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  code VARCHAR(64) NOT NULL UNIQUE,
  target_url TEXT NOT NULL,
  title VARCHAR(500),
  created_by VARCHAR(255),
  clicks BIGINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_short_links_created_by_created_at ON short_links (created_by, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_short_links_created_at ON short_links (created_at DESC);

CREATE TABLE IF NOT EXISTS short_link_clicks (
  id UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  link_id UUID NOT NULL REFERENCES short_links (id) ON DELETE CASCADE,
  referrer TEXT,
  user_agent TEXT,
  country VARCHAR(2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_short_link_clicks_link_id_created_at ON short_link_clicks (link_id, created_at DESC);
