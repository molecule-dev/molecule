CREATE TABLE IF NOT EXISTS gift_cards (
  id UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  code_hash VARCHAR(64) NOT NULL UNIQUE,
  code_last4 VARCHAR(4) NOT NULL,
  initial_balance_cents BIGINT NOT NULL CHECK (initial_balance_cents > 0),
  balance_cents BIGINT NOT NULL CHECK (balance_cents >= 0),
  currency VARCHAR(3) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'depleted', 'disabled', 'expired')),
  recipient_email VARCHAR(254),
  expires_at TIMESTAMPTZ,
  metadata JSONB,
  transaction_count BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gift_cards_created_at ON gift_cards (created_at DESC);

CREATE TABLE IF NOT EXISTS gift_card_transactions (
  id UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  card_id UUID NOT NULL REFERENCES gift_cards (id),
  type VARCHAR(16) NOT NULL CHECK (type IN ('issue', 'redeem', 'refund', 'adjust')),
  amount_cents BIGINT NOT NULL CHECK (amount_cents <> 0),
  balance_after_cents BIGINT NOT NULL CHECK (balance_after_cents >= 0),
  sequence_number BIGINT NOT NULL,
  reference_id VARCHAR(255),
  idempotency_key VARCHAR(255) UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (card_id, sequence_number)
);

CREATE INDEX IF NOT EXISTS idx_gift_card_transactions_reference_id ON gift_card_transactions (reference_id);
