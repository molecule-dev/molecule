CREATE TABLE IF NOT EXISTS referral_codes (
  id UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  user_id VARCHAR(255) NOT NULL,
  code VARCHAR(32) NOT NULL UNIQUE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  max_uses INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
  uses INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),
  expires_at TIMESTAMPTZ,
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_referral_codes_user_id_created_at ON referral_codes (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS referral_attributions (
  id UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  code_id UUID NOT NULL REFERENCES referral_codes (id),
  referrer_id VARCHAR(255) NOT NULL,
  referee_id VARCHAR(255) NOT NULL UNIQUE,
  status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'qualified', 'rewarded', 'rejected')),
  reward_amount_cents BIGINT CHECK (reward_amount_cents IS NULL OR reward_amount_cents >= 0),
  reward_currency VARCHAR(3),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (referrer_id <> referee_id)
);

CREATE INDEX IF NOT EXISTS idx_referral_attributions_referrer_id_status ON referral_attributions (referrer_id, status);
CREATE INDEX IF NOT EXISTS idx_referral_attributions_code_id ON referral_attributions (code_id);
