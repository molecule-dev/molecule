CREATE TABLE IF NOT EXISTS "payment_method_customers" (
  "userId" uuid NOT NULL,
  "provider" text NOT NULL,
  "customerId" text NOT NULL,
  PRIMARY KEY ("userId", "provider"),
  UNIQUE ("provider", "customerId")
);
