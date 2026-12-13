# frozen_string_literal: true

require 'time'
require_relative '../../bond'
require_relative '../../http'
require_relative '../../payments'
require_relative '../../secrets'
require_relative 'apple_v2'

module Molecule
  module Providers
    module Payments
      # Apple verifyReceipt status descriptions and normalization helpers.
      module AppleNormalization
        STATUS_DESCRIPTIONS = {
          21_000 => 'The request to Apple was not a valid JSON POST (malformed request).',
          21_002 => 'The receipt data was malformed or missing.',
          21_003 => 'The receipt could not be authenticated — not a genuine App Store receipt.',
          21_004 => 'The shared secret does not match Apple’s records — APPLE_SHARED_SECRET is missing or wrong ' \
                    '(App Store Connect → App Information → App-Specific Shared Secret).',
          21_005 => 'Apple’s receipt server is temporarily unavailable — retry later.',
          21_006 => 'The receipt is valid but the subscription has expired.',
          21_007 => 'This is a SANDBOX receipt sent to the production endpoint (rejected unless ' \
                    'APPLE_ALLOW_SANDBOX_RECEIPTS=true, for local/CI testing only).',
          21_008 => 'This is a PRODUCTION receipt sent to the sandbox endpoint.',
          21_009 => 'Internal Apple data access error — retry later.',
          21_010 => 'The user account cannot be found or has been deleted.'
        }.freeze

        def describe_apple_status(status)
          STATUS_DESCRIPTIONS.fetch(status, 'Unrecognized Apple verifyReceipt status.')
        end

        def get_latest_subscription(response)
          list = response[:latest_receipt_info] || response.dig(:receipt, :in_app) || []
          list.reduce(nil) do |latest, current|
            cur_exp = parse_apple_timestamp(current[:expires_date_ms])
            next latest unless cur_exp
            next current unless latest

            cur_exp > parse_apple_timestamp(latest[:expires_date_ms]) ? current : latest
          end
        end

        def subscription_active?(subscription, now_ms: (Time.now.to_f * 1000).floor)
          return false unless subscription && subscription[:expires_date_ms]
          return false if subscription[:cancellation_date] || subscription[:cancellation_date_ms]

          expires_at = parse_apple_timestamp(subscription[:expires_date_ms])
          !expires_at.nil? && expires_at > now_ms
        end
        alias is_subscription_active subscription_active?

        def get_auto_renew_status(response, original_transaction_id)
          renewal = response[:pending_renewal_info]&.find do |item|
            item[:original_transaction_id] == original_transaction_id
          end
          return true if renewal&.dig(:auto_renew_status) == '1'
          return false if renewal&.dig(:auto_renew_status) == '0'

          nil
        end

        def normalize_subscription(subscription, renewal_response = nil, now_ms: (Time.now.to_f * 1000).floor)
          active = subscription_active?(subscription, now_ms:)
          will_renew = resolve_will_renew(subscription, renewal_response, active)
          { provider: 'apple', subscriptionId: subscription[:original_transaction_id],
            productId: subscription[:product_id], status: apple_status(subscription, active), isActive: active,
            currentPeriodStart: parse_apple_timestamp(subscription[:purchase_date_ms]),
            currentPeriodEnd: parse_apple_timestamp(subscription[:expires_date_ms]) || 0,
            willRenew: will_renew, canceledAt: parse_apple_timestamp(subscription[:cancellation_date_ms]),
            rawData: subscription }.compact
        end

        private

        def parse_apple_timestamp(value)
          value.is_a?(String) && /\A\d{1,16}\z/.match?(value) ? value.to_i : nil
        end

        def to_iso_expires(expires_date_ms)
          return nil if expires_date_ms.to_s.empty?

          ms = Integer(expires_date_ms, 10, exception: false)
          return nil unless ms && ms.abs <= AppleEvents::MAX_DATE_MS

          Time.at(Rational(ms, 1000)).utc.iso8601(3)
        end

        def resolve_will_renew(subscription, renewal_response, active)
          auto = (get_auto_renew_status(renewal_response, subscription[:original_transaction_id]) if renewal_response)
          auto.nil? ? active : auto
        end

        def apple_status(subscription, active)
          return 'canceled' if subscription[:cancellation_date] || subscription[:cancellation_date_ms]
          return 'expired' unless active

          subscription[:is_trial_period] == 'true' ? 'trialing' : 'active'
        end

        def build_verified(response, sub)
          auto = get_auto_renew_status(response, sub[:original_transaction_id])
          { productId: sub[:product_id], transactionId: sub[:original_transaction_id],
            expiresAt: to_iso_expires(sub[:expires_date_ms]),
            autoRenews: auto.nil? ? subscription_active?(sub) : auto, data: sub }.compact
        end

        def valid_v1_state?(sub, type)
          return false if sub[:original_transaction_id].to_s.empty? || sub[:product_id].to_s.empty?

          active = subscription_active?(sub)
          canceled = !sub[:cancellation_date].nil? || !sub[:cancellation_date_ms].nil?
          case type
          when 'renewed' then active
          when 'expired' then !active
          when 'canceled', 'refund' then canceled
          else true
          end
        end
      end

      # Apple In-App Purchase payment provider implementing verifyReceipt and v1/v2 notifications.
      class Apple
        include AppleNormalization

        VERIFY_URLS = {
          production: 'https://buy.itunes.apple.com/verifyReceipt',
          sandbox: 'https://sandbox.itunes.apple.com/verifyReceipt'
        }.freeze

        def provider_name = 'apple'
        def verify_flow = 'receipt'
        def notification_flow = 'server-notification'

        def verify_receipt_raw(receipt_data, use_sandbox: false)
          secret = require_shared_secret
          allow = AppleEvents.setting('APPLE_ALLOW_SANDBOX_RECEIPTS', 'false') == 'true'
          raise 'Sandbox receipts are not accepted.' if use_sandbox && !allow

          data = post_receipt(use_sandbox, receipt_data, secret)
          handle_receipt_response(data, receipt_data, use_sandbox:, allow:)
        rescue StandardError
          Bond.logger.error('Apple receipt verification request failed')
          raise
        end

        def verify_receipt(receipt, product_id)
          response = verify_receipt_raw(receipt)
          return warn_status(response[:status]) unless response[:status].zero?

          sub = matching_active_subscription(response, product_id)
          build_verified(response, sub) if sub
        rescue StandardError => e
          raise if Molecule::Payments.config_not_configured_error?(e)

          Bond.logger.error('Apple subscription verification failed')
          nil
        end

        def parse_notification(body, trusted_root: AppleJws::APPLE_ROOT_CA_G3_DER, now: Time.now)
          return nil unless body.is_a?(Hash)

          signed = body[:signedPayload] || body['signedPayload']
          return AppleV2.parse_v2_notification(signed, trusted_root, now:) if signed.is_a?(String)

          parse_v1_notification(body)
        rescue StandardError
          Bond.logger.error('Apple notification verification failed')
          nil
        end

        def decode_and_verify_jws(compact_jws, trusted_root = AppleJws::APPLE_ROOT_CA_G3_DER, now: Time.now)
          AppleJws.decode_and_verify_jws(compact_jws, trusted_root, now:)
        end

        def parse_v2_notification(signed_payload, trusted_root = AppleJws::APPLE_ROOT_CA_G3_DER, now: Time.now)
          AppleV2.parse_v2_notification(signed_payload, trusted_root, now:)
        end

        private

        def require_shared_secret
          secret = ENV.fetch('APPLE_SHARED_SECRET', nil)
          return secret unless secret.to_s.empty?

          Secrets.register_package('@molecule/api-payments-apple')
          raise Secrets.config_not_configured_error('APPLE_SHARED_SECRET', 'payments')
        end

        def post_receipt(use_sandbox, receipt_data, secret)
          endpoint = VERIFY_URLS.fetch(use_sandbox ? :sandbox : :production)
          Molecule::HTTP.post(endpoint, { 'receipt-data' => receipt_data, password: secret,
                                          'exclude-old-transactions' => true }).fetch(:data)
        end

        def handle_receipt_response(data, receipt_data, use_sandbox:, allow:)
          if data[:status] == 21_007 && !use_sandbox
            raise 'Sandbox receipts are not accepted.' unless allow

            return verify_receipt_raw(receipt_data, use_sandbox: true)
          end

          raise 'Sandbox receipts are not accepted.' if data[:environment] == 'Sandbox' && !allow

          check_bundle_id(data)
          data
        end

        def check_bundle_id(data)
          bundle = AppleEvents.setting('APPLE_IAP_BUNDLE_ID', '')
          return unless data[:status].zero? && !bundle.empty? && data.dig(:receipt, :bundle_id) != bundle

          raise 'Receipt belongs to another App Store bundle.'
        end

        def warn_status(status)
          Bond.logger.warn("Apple receipt verification returned status #{status}: #{describe_apple_status(status)}")
          nil
        end

        def matching_active_subscription(response, product_id)
          sub = get_latest_subscription(response)
          sub if sub && sub[:product_id] == product_id && subscription_active?(sub)
        end

        def parse_v1_notification(body)
          event_name = body[:notification_type] || body['notification_type']
          return nil if !event_name.is_a?(String) || event_name.empty?
          return nil if %w[TEST CONSUMPTION_REQUEST].include?(event_name)

          latest = body.dig(:unified_receipt, :latest_receipt) || body[:latest_receipt]
          verify_v1_receipt(latest, AppleEvents.subscription_event(event_name)) unless latest.to_s.empty?
        end

        def verify_v1_receipt(latest_receipt, type)
          verified = verify_receipt_raw(latest_receipt)
          sub = verified[:status].zero? ? get_latest_subscription(verified) : nil
          return nil unless sub && valid_v1_state?(sub, type)

          { transactionId: sub[:original_transaction_id], productId: sub[:product_id], type:,
            expiresAt: to_iso_expires(sub[:expires_date_ms]),
            autoRenews: get_auto_renew_status(verified, sub[:original_transaction_id]) }.compact
        end
      end
    end
  end
end
