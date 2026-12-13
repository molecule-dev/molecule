# frozen_string_literal: true

require 'json'
require 'openssl'

module Molecule
  module Providers
    module Kyc
      # Stripe Identity webhook signature verification, header lookup, and status mapping.
      module StripeIdentityWebhook
        STATUS_MAP = {
          'verified' => 'verified', 'canceled' => 'canceled', 'processing' => 'processing',
          'requires_input' => 'requires_input', 'requires_action' => 'requires_input'
        }.freeze
        VALID_TYPES = %w[document id_number address].freeze
        EVENT_MAP = {
          'identity.verification_session.verified' => 'verification.verified',
          'identity.verification_session.requires_input' => 'verification.requires_input',
          'identity.verification_session.canceled' => 'verification.canceled'
        }.freeze

        module_function

        def map_status(raw) = STATUS_MAP.fetch(raw.to_s, 'pending')
        def map_type(raw) = VALID_TYPES.include?(raw) ? raw : nil
        def map_event_type(raw) = EVENT_MAP[raw.to_s]

        def header_value(headers, name)
          return nil unless headers.is_a?(Hash)

          target = name.downcase
          _, value = headers.find { |key, _| key.to_s.downcase == target }
          return value.first if value.is_a?(Array)

          value if value.is_a?(String)
        end

        def verify_stripe_signature(payload, signature_header, secret, tolerance_seconds,
                                    now: (Time.now.to_f * 1000).floor)
          raise 'Stripe Identity webhook signature missing' if signature_header.to_s.empty?

          parsed = parse_signature_header(signature_header)
          raise 'Stripe Identity webhook signature malformed' unless parsed

          age = ((now / 1000) - parsed[:timestamp]).abs
          raise 'Stripe Identity webhook signature expired' if age > tolerance_seconds

          check_digest(payload, parsed, secret)
        end

        def parse_signature_header(raw)
          state = { timestamp: nil, signatures: [] }
          raw.split(',').each { |pair| parse_sig_pair(pair, state) }
          state if state[:timestamp] && !state[:signatures].empty?
        end

        def parse_sig_pair(pair, state)
          key, val = pair.split('=', 2).map(&:strip)
          return if key.to_s.empty? || val.to_s.empty?

          if key == 't' && /\A\d+\z/.match?(val)
            state[:timestamp] = val.to_i
          elsif key == 'v1'
            state[:signatures] << val.downcase
          end
        end

        def check_digest(payload, parsed, secret)
          expected = OpenSSL::HMAC.hexdigest('SHA256', secret, "#{parsed[:timestamp]}.#{payload}")
          matched = parsed[:signatures].any? do |sig|
            sig.bytesize == expected.bytesize && OpenSSL.secure_compare(sig, expected)
          end
          raise 'Stripe Identity webhook signature mismatch' unless matched
        end

        def parse_webhook_event(raw_body)
          event = parse_webhook_json(raw_body)
          normalized_type = map_event_type(event[:type])
          raise "Stripe Identity webhook event type not supported: #{event[:type]}" unless normalized_type

          build_webhook_result(event, normalized_type)
        end

        def parse_webhook_json(raw_body)
          JSON.parse(raw_body.to_s, symbolize_names: true)
        rescue JSON::ParserError
          raise 'Stripe Identity webhook payload is not valid JSON'
        end

        def build_webhook_result(event, normalized_type)
          session = event.dig(:data, :object) || {}
          session_id = session[:id]
          raise 'Stripe Identity webhook payload missing session id' if session_id.to_s.empty?

          metadata = session[:metadata]
          { type: normalized_type, sessionId: session_id, userId: metadata&.dig(:molecule_user_id),
            verificationType: map_type(session[:type]), metadata:,
            lastErrorCode: session.dig(:last_error, :code),
            lastErrorReason: session.dig(:last_error, :reason), raw: event.dup }.compact
        end
      end

      # Session projection and sanitized error helpers for Stripe Identity REST calls.
      module StripeIdentityFormat
        module_function

        def sanitize_error(scope, status: nil, code: nil)
          parts = ["Stripe Identity #{scope} failed"]
          parts << "status=#{status}" unless status.nil?
          parts << "code=#{code}" unless code.to_s.empty?
          RuntimeError.new(parts.join(' '))
        end

        def to_session(raw)
          session_id = raw[:id]
          raise 'Stripe Identity createSession failed: missing id in response' if session_id.to_s.empty?

          { sessionId: session_id, url: raw[:url],
            expiresAt: raw[:expires_at] ? raw[:expires_at] * 1000 : nil }.compact.merge(url: raw[:url])
        end

        def to_status(raw)
          session_id = raw[:id]
          raise 'Stripe Identity getStatus failed: missing id in response' if session_id.to_s.empty?

          { sessionId: session_id, status: StripeIdentityWebhook.map_status(raw[:status]),
            type: StripeIdentityWebhook.map_type(raw[:type]),
            lastErrorCode: raw.dig(:last_error, :code),
            lastErrorReason: raw.dig(:last_error, :reason) }.compact
        end
      end
    end
  end
end
