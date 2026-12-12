# frozen_string_literal: true

require 'openssl'
require 'time'
require_relative '../../bond'
require_relative '../../config'
require_relative '../../secrets'

module Molecule
  module Providers
    module Payments
      # Constant-time header and HMAC-SHA256 verification for RevenueCat webhooks.
      module RevenueCatSignature
        SIGNATURE_HEADER = 'x-revenuecat-webhook-signature'
        DEFAULT_TOLERANCE_SECONDS = 300

        module_function

        def constant_time_equals?(first, second)
          digest_a = OpenSSL::HMAC.digest('SHA256', 'molecule-compare', first.to_s)
          digest_b = OpenSSL::HMAC.digest('SHA256', 'molecule-compare', second.to_s)
          OpenSSL.secure_compare(digest_a, digest_b)
        end

        def parse_signature_header(header)
          parts = header.to_s.split(',').each_with_object({}) { |seg, acc| store_sig_segment(seg, acc) }
          return nil if parts['t'].to_s.empty? || parts['v1'].to_s.empty?

          { timestamp: parts['t'], signature: parts['v1'] }
        end

        def store_sig_segment(segment, acc)
          key, value = segment.split('=', 2)
          return unless key && value

          trimmed = key.strip
          acc[trimmed] = value.strip unless trimmed.empty?
        end

        def verify_webhook_signature?(raw_body, header, secret, tolerance_seconds: DEFAULT_TOLERANCE_SECONDS,
                                      now: (Time.now.to_f * 1000).floor)
          parsed = parse_signature_header(header)
          return false unless parsed

          stamp = Float(parsed[:timestamp], exception: false)
          return false unless stamp&.finite?

          expected = OpenSSL::HMAC.hexdigest('SHA256', secret, "#{parsed[:timestamp]}.#{raw_body}")
          return false unless constant_time_equals?(expected, parsed[:signature])

          ((now / 1000.0) - stamp).abs <= tolerance_seconds
        end

        def verify_webhook_authorization?(header, expected)
          !header.to_s.empty? && constant_time_equals?(header, expected)
        end

        def read_header(headers, name)
          return nil unless headers.is_a?(Hash)

          _, value = headers.find { |key, _| key.to_s.downcase == name }
          value.is_a?(Array) ? value.first : value
        end
      end

      # RevenueCat webhook authentication and event normalization.
      module RevenueCatWebhook
        EVENT_TYPE_MAP = {
          'INITIAL_PURCHASE' => 'created', 'NON_RENEWING_PURCHASE' => 'created',
          'RENEWAL' => 'renewed', 'UNCANCELLATION' => 'renewed', 'PRODUCT_CHANGE' => 'renewed',
          'SUBSCRIPTION_EXTENDED' => 'renewed', 'REFUND_REVERSED' => 'renewed',
          'TEMPORARY_ENTITLEMENT_GRANT' => 'renewed', 'EXPIRATION' => 'expired',
          'SUBSCRIPTION_PAUSED' => 'paused', 'BILLING_ISSUE' => 'billing_issue'
        }.freeze
        NON_ENTITLEMENT_TYPES = %w[
          TRANSFER INVOICE_ISSUANCE SUBSCRIBER_ALIAS EXPERIMENT_ENROLLMENT VIRTUAL_CURRENCY_TRANSACTION
        ].freeze
        NON_RENEWING_TYPES = %w[
          NON_RENEWING_PURCHASE CANCELLATION EXPIRATION SUBSCRIPTION_PAUSED BILLING_ISSUE TEMPORARY_ENTITLEMENT_GRANT
        ].freeze

        module_function

        def map_event_type(event)
          type = event[:type].to_s
          return event[:cancel_reason] == 'CUSTOMER_SUPPORT' ? 'refund' : 'unsubscribed' if type == 'CANCELLATION'

          EVENT_TYPE_MAP.fetch(type) { type.downcase }
        end

        def map_event_status(event, now: (Time.now.to_f * 1000).floor)
          type = event[:type].to_s
          fixed = fixed_event_status(type, event[:cancel_reason])
          return fixed if fixed

          exp = event[:expiration_at_ms]
          return 'expired' if !exp.nil? && exp <= now

          event[:period_type].to_s.upcase == 'TRIAL' ? 'trialing' : 'active'
        end

        def fixed_event_status(type, cancel_reason)
          return 'canceled' if type == 'CANCELLATION' && cancel_reason == 'CUSTOMER_SUPPORT'
          return 'expired' if type == 'EXPIRATION'
          return 'paused' if type == 'SUBSCRIPTION_PAUSED'

          'past_due' if type == 'BILLING_ISSUE'
        end

        def authenticate_webhook?(raw_body, headers, now: (Time.now.to_f * 1000).floor)
          auth = ENV.fetch('REVENUECAT_WEBHOOK_AUTHORIZATION', nil).to_s
          secret = ENV.fetch('REVENUECAT_WEBHOOK_SIGNING_SECRET', nil).to_s
          missing_webhook_secret if auth.empty? && secret.empty?
          (auth.empty? || check_auth_header?(headers, auth)) &&
            (secret.empty? || check_hmac_header?(raw_body, headers, secret, now))
        end

        def missing_webhook_secret
          Secrets.register_package('@molecule/api-payments-revenuecat')
          raise Secrets.config_not_configured_error('REVENUECAT_WEBHOOK_SIGNING_SECRET',
                                                    'RevenueCat webhook authentication')
        end

        def check_auth_header?(headers, expected)
          RevenueCatSignature.verify_webhook_authorization?(
            RevenueCatSignature.read_header(headers, 'authorization'), expected
          )
        end

        def check_hmac_header?(raw_body, headers, secret, now)
          header = RevenueCatSignature.read_header(headers, RevenueCatSignature::SIGNATURE_HEADER)
          return false if header.to_s.empty?

          tolerance = resolve_tolerance
          RevenueCatSignature.verify_webhook_signature?(raw_body, header, secret, tolerance_seconds: tolerance, now:)
        end

        def resolve_tolerance
          default = RevenueCatSignature::DEFAULT_TOLERANCE_SECONDS.to_s
          raw = config_or_env('REVENUECAT_WEBHOOK_TOLERANCE_SECONDS', default)
          val = Float(raw.to_s.strip, exception: false)
          val&.finite? && val.positive? ? val : RevenueCatSignature::DEFAULT_TOLERANCE_SECONDS
        end

        def config_or_env(name, default)
          return ENV.fetch(name, default) unless Molecule::Config.provider?

          Molecule::Config.get(name, default) || ENV.fetch(name, default)
        end

        def parse_webhook_event(body, now: (Time.now.to_f * 1000).floor)
          event = body.is_a?(Hash) ? body[:event] : nil
          return nil unless event.is_a?(Hash) && !event[:type].to_s.empty?
          return { type: 'test' } if event[:type] == 'TEST'
          return nil if blocked_sandbox?(event)

          build_webhook_result(event, now)
        end

        def blocked_sandbox?(event)
          event[:environment].to_s.upcase == 'SANDBOX' && !RevenueCat.sandbox_purchases_allowed?
        end

        def build_webhook_result(event, now)
          type = map_event_type(event)
          return { type: } if NON_ENTITLEMENT_TYPES.include?(event[:type])

          status = map_event_status(event, now:)
          exp = event[:expiration_at_ms]
          valid = exp.is_a?(Numeric) && exp.finite? && exp.abs <= 8.64e15
          expires = valid ? Time.at(Rational(exp, 1000)).utc.iso8601(3) : nil
          { type:, subscription: webhook_subscription(event, status, expires) }
        end

        def webhook_subscription(event, status, expires)
          { customerId: event[:original_app_user_id] || event[:app_user_id], productId: event[:product_id],
            priceId: event[:entitlement_ids]&.first, expiresAt: expires,
            autoRenews: !NON_RENEWING_TYPES.include?(event[:type]), status:,
            isActive: %w[active trialing].include?(status) }.compact
        end
      end
    end
  end
end
