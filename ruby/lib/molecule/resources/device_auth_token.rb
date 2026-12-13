# frozen_string_literal: true

require 'openssl'
require 'securerandom'
require 'time'
require 'json'
require_relative '../database'

module Molecule
  # The plaintext is returned once. Only its digest and last four characters are persisted.
  module DeviceAuthToken
    TABLE = 'device_auth_tokens'
    DEFAULT_PREFIX = 'dvt_'
    PLAINTEXT_BYTES = 32
    MASKED_TAIL_LENGTH = 4
    TIMES = %i[created_at expires_at last_used_at revoked_at].freeze
    FIELDS = %i[id device_id hashed_token masked scopes last_used_at last_used_ip expires_at created_at revoked_at
                version].freeze

    class << self
      def generate_plaintext_token(prefix = DEFAULT_PREFIX)
        prefix + SecureRandom.urlsafe_base64(PLAINTEXT_BYTES, false)
      end

      def hash_plaintext_token(value) = OpenSSL::Digest::SHA256.hexdigest(value)

      def mask_plaintext_token(value, prefix = nil)
        prefix ||= value[/\A[a-z]+(?:_[a-z]+)*_/] || DEFAULT_PREFIX
        "#{prefix}…#{value.chars.last(MASKED_TAIL_LENGTH).join}"
      end

      def constant_time_equal(left, right)
        length = [left.bytesize, right.bytesize].max
        equal = OpenSSL.fixed_length_secure_compare(left.b.ljust(length, "\0"), right.b.ljust(length, "\0"))
        equal && left.bytesize == right.bytesize
      end

      def issue_token(device_id:, prefix: DEFAULT_PREFIX, scopes: [], expires_at: nil)
        plaintext = generate_plaintext_token(prefix)
        attrs = { device_id:, hashed_token: hash_plaintext_token(plaintext),
                  masked: mask_plaintext_token(plaintext, prefix),
                  scopes:, last_used_at: nil, last_used_ip: nil, expires_at:, revoked_at: nil, version: 1 }
        row = Database.create(TABLE, attrs)[:data]
        raise 'Failed to issue device auth token' unless row

        { token: normalize(row), plaintext: plaintext }
      end

      def verify_token(plaintext)
        digest = hash_plaintext_token(plaintext.is_a?(String) ? plaintext : '')
        row = Database.find_one(TABLE, [{ field: 'hashed_token', operator: '=', value: digest }])
        return unless row

        token = normalize(row)
        return unless constant_time_equal(token[:hashed_token], digest)
        return if token[:revoked_at] || (token[:expires_at] && token[:expires_at] <= Time.now)

        token
      end

      def revoke_token(id)
        Database.update_by_id(TABLE, id, revoked_at: Time.now.utc)
        nil
      end

      def record_token_use(id, ip = nil)
        attrs = { last_used_at: Time.now.utc }
        attrs[:last_used_ip] = ip if ip.is_a?(String) && !ip.empty?
        Database.update_by_id(TABLE, id, attrs)
        nil
      end

      def list_tokens(device_id)
        where = [{ field: 'device_id', operator: '=', value: device_id }]
        Database.find_many(TABLE, where:, orderBy: [{ field: 'created_at', direction: 'desc' }]).map do |r|
          normalize(r)
        end
      end

      def rotate_token(id)
        row = Database.find_by_id(TABLE, id)
        raise 'Device auth token not found' unless row

        revoke_token(id)
        issue_token(**normalize(row).slice(:device_id, :scopes, :expires_at))
      end

      private

      def normalize(row)
        attrs = row.transform_keys(&:to_sym).slice(*FIELDS)
        TIMES.each { |key| attrs[key] = time(attrs[key]) }
        attrs[:created_at] ||= Time.at(0).utc
        attrs.merge(scopes: scopes(attrs[:scopes]), version: 1)
      end

      def time(value)
        return value if value.is_a?(Time)

        Time.parse(value.to_s).utc if value
      end

      def scopes(value)
        return value if value.is_a?(Array)
        return [] unless value.is_a?(String)

        parsed = JSON.parse(value)
        parsed.is_a?(Array) ? parsed.map(&:to_s) : []
      rescue JSON::ParserError
        []
      end
    end
  end
end
