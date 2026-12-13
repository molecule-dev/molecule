# frozen_string_literal: true

require 'securerandom'
require_relative '../support'

module Molecule
  module Resources
    module Collaboration
      module Subscriber
        TABLE = 'subscribers'
        CHANNELS = %w[email sms webhook].freeze
        STATUSES = %w[pending confirmed unsubscribed].freeze
        PERMISSION_ACTION = 'manage'
        PERMISSION_RESOURCE = 'subscriber'
        ADMIN_PERMISSION = 'subscriber:manage'
        EMAIL_RE = /\A[^\s@]+@[^\s@]+\.[^\s@]+\z/
        PHONE_RE = /\A\+?[1-9]\d{6,14}\z/
        URL_RE = %r{\Ahttps?://.+}i

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "subscribers" (
            "id" UUID PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
            "channel" TEXT NOT NULL CHECK ("channel" IN ('email', 'sms', 'webhook')),
            "address" TEXT NOT NULL,
            "topic" TEXT,
            "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'confirmed', 'unsubscribed')),
            "confirmToken" TEXT NOT NULL,
            "unsubscribeToken" TEXT NOT NULL,
            "metadata" JSONB,
            "confirmedAt" TIMESTAMPTZ,
            "unsubscribedAt" TIMESTAMPTZ,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_channel_address_topic"
            ON "subscribers" ("channel", "address", COALESCE("topic", ''));
          CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_confirmToken" ON "subscribers" ("confirmToken");
          CREATE UNIQUE INDEX IF NOT EXISTS "idx_subscribers_unsubscribeToken"
            ON "subscribers" ("unsubscribeToken");
          CREATE INDEX IF NOT EXISTS "idx_subscribers_status" ON "subscribers" ("status");
          CREATE INDEX IF NOT EXISTS "idx_subscribers_topic" ON "subscribers" ("topic");
        SQL

        # Token generation, address validation, public projection, and admin authorizers.
        module Utilities
          module_function

          def generate_token(byte_length = 32) = SecureRandom.urlsafe_base64(byte_length, false)

          def valid_address?(channel, address)
            return false unless address.is_a?(String) && !address.empty?

            case channel
            when 'email' then EMAIL_RE.match?(address)
            when 'sms' then PHONE_RE.match?(address)
            when 'webhook' then URL_RE.match?(address)
            else false
            end
          end

          alias is_valid_address valid_address?

          def subscriber_channel?(value) = value.is_a?(String) && CHANNELS.include?(value)
          alias is_subscriber_channel subscriber_channel?

          def subscriber_status?(value) = value.is_a?(String) && STATUSES.include?(value)
          alias is_subscriber_status subscriber_status?

          def parse_metadata(raw) = Support.parse_json_object(raw)

          def to_public_subscriber(row)
            {
              'id' => row['id'], 'channel' => row['channel'], 'address' => row['address'],
              'topic' => row['topic'], 'status' => row['status'], 'metadata' => parse_metadata(row['metadata']),
              'confirmedAt' => row['confirmedAt'], 'unsubscribedAt' => row['unsubscribedAt'],
              'createdAt' => row['createdAt'], 'updatedAt' => row['updatedAt']
            }
          end

          def subscriber_admin?(res)
            AdminAuth.admin?(res, action: PERMISSION_ACTION, resource: PERMISSION_RESOURCE)
          end

          alias is_subscriber_admin subscriber_admin?

          def require_admin
            lambda do |_req, res, nxt|
              unless Support.session_user_id(res)
                return nxt.call(I18n.t('resource.error.unauthorized',
                                       default: 'Unauthorized.'))
              end
              return nxt.call if subscriber_admin?(res)

              nxt.call(I18n.t('subscriber.error.forbidden', default: 'Admin access required to manage subscribers'))
            end
          end
        end
      end
    end
  end
end
