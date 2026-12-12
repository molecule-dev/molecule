# frozen_string_literal: true

require 'securerandom'
require 'time'

module Molecule
  module Testing
    # Resource fixture factories for users, devices, and sessions.
    module Fixtures
      SEVEN_DAYS_SECONDS = 7 * 24 * 60 * 60

      module_function

      def create_user_fixture(overrides = nil)
        ovr = overrides || {}
        now = Time.now.utc.iso8601(3)
        {
          id: pick_override(ovr, :id, SecureRandom.uuid),
          username: pick_override(ovr, :username, "user_#{base36_token(8)}"),
          email: pick_override(ovr, :email, "#{base36_token(8)}@test.molecule.dev"),
          name: pick_override(ovr, :name, nil),
          createdAt: pick_override(ovr, :createdAt, now),
          updatedAt: pick_override(ovr, :updatedAt, now)
        }
      end

      def create_device_fixture(overrides = nil)
        ovr = overrides || {}
        now = Time.now.utc.iso8601(3)
        {
          id: pick_override(ovr, :id, SecureRandom.uuid),
          userId: pick_override(ovr, :userId, SecureRandom.uuid),
          platform: pick_override(ovr, :platform, 'web'),
          createdAt: pick_override(ovr, :createdAt, now),
          updatedAt: pick_override(ovr, :updatedAt, now)
        }
      end

      def create_session_fixture(overrides = nil)
        ovr = overrides || {}
        expires = (Time.now.utc + SEVEN_DAYS_SECONDS).iso8601(3)
        {
          userId: pick_override(ovr, :userId, SecureRandom.uuid),
          deviceId: pick_override(ovr, :deviceId, SecureRandom.uuid),
          token: pick_override(ovr, :token, "test_token_#{base36_token(11)}"),
          expiresAt: pick_override(ovr, :expiresAt, expires)
        }
      end

      def create_many(factory, count)
        Array.new(count) { |idx| factory.call(idx) }
      end

      def pick_override(ovr, key, fallback)
        return ovr[key] if ovr.key?(key) && !ovr[key].nil?
        return ovr[key.to_s] if ovr.key?(key.to_s) && !ovr[key.to_s].nil?

        fallback
      end

      def base36_token(length)
        SecureRandom.random_number(36**length).to_s(36).rjust(length, '0')[0, length]
      end
    end
  end
end
