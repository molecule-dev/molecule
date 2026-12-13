# frozen_string_literal: true

module Molecule
  module Resources
    module Commerce
      module PaymentMethod
        CUSTOMERS_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "payment_method_customers" (
            "userId" uuid NOT NULL,
            "provider" text NOT NULL,
            "customerId" text NOT NULL,
            PRIMARY KEY ("userId", "provider"),
            UNIQUE ("provider", "customerId")
          );
        SQL

        METHODS_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "payment_methods" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "userId" UUID NOT NULL,
            "provider" TEXT NOT NULL,
            "providerCustomerId" TEXT NOT NULL,
            "providerPaymentMethodId" TEXT NOT NULL,
            "last4" TEXT NOT NULL,
            "brand" TEXT NOT NULL,
            "expMonth" INTEGER NOT NULL CHECK ("expMonth" BETWEEN 1 AND 12),
            "expYear" INTEGER NOT NULL CHECK ("expYear" > 0),
            "isDefault" BOOLEAN NOT NULL DEFAULT false,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );

          CREATE INDEX IF NOT EXISTS "payment_methods_userId_idx" ON "payment_methods" ("userId");
          CREATE INDEX IF NOT EXISTS "payment_methods_provider_idx" ON "payment_methods" ("provider");
          CREATE UNIQUE INDEX IF NOT EXISTS "payment_methods_providerPaymentMethodId_idx"
            ON "payment_methods" ("providerPaymentMethodId");
          CREATE UNIQUE INDEX IF NOT EXISTS "payment_methods_userId_default_idx"
            ON "payment_methods" ("userId") WHERE "isDefault" = true;
        SQL

        SCHEMA_SQL = "#{CUSTOMERS_SQL}\n#{METHODS_SQL}".freeze
      end
    end
  end
end
