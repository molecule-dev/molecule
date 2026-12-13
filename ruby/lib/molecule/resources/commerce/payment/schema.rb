# frozen_string_literal: true

module Molecule
  module Resources
    module Commerce
      module Payment
        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "payments" (
            "id" uuid PRIMARY KEY NOT NULL,
            "createdAt" timestamptz DEFAULT current_timestamp NOT NULL,
            "updatedAt" timestamptz DEFAULT current_timestamp NOT NULL,
            "userId" uuid NOT NULL,
            "transactionId" text,
            "productId" text NOT NULL,
            "platformKey" text NOT NULL DEFAULT '',
            "data" jsonb,
            "receipt" text
          );
          CREATE INDEX IF NOT EXISTS "payments_createdAt_index" ON "payments" ("createdAt");
          CREATE INDEX IF NOT EXISTS "payments_updatedAt_index" ON "payments" ("updatedAt");
          CREATE INDEX IF NOT EXISTS "payments_userId_index" ON "payments" ("userId");
          CREATE UNIQUE INDEX IF NOT EXISTS "payments_platformKey_transactionId_unique" ON "payments" ("platformKey", "transactionId");
          CREATE INDEX IF NOT EXISTS "payments_productId_index" ON "payments" ("productId");
        SQL

        RESOURCE = {
          'name' => 'Payment',
          'tableName' => 'payments',
          'schema' => {
            'type' => 'object',
            'additionalProperties' => false,
            'properties' => {
              'id' => { 'type' => 'string' }, 'createdAt' => { 'type' => 'string' },
              'updatedAt' => { 'type' => 'string' }, 'userId' => { 'type' => 'string' },
              'platformKey' => { 'type' => 'string' },
              'transactionId' => { 'type' => 'string', 'nullable' => true },
              'productId' => { 'type' => 'string' },
              'data' => { 'type' => 'object', 'nullable' => true },
              'receipt' => { 'type' => 'string', 'nullable' => true }
            },
            'required' => %w[userId platformKey productId].freeze
          }.freeze
        }.freeze
      end
    end
  end
end
