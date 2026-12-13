# frozen_string_literal: true

require 'time'
require_relative '../../bond'
require_relative '../../config'
require_relative 'apple_jws'

module Molecule
  module Providers
    module Payments
      # App Store notification event vocabulary and configuration helper.
      module AppleEvents
        EVENT_TYPES = {
          'SUBSCRIBED' => 'renewed', 'DID_RENEW' => 'renewed', 'DID_CHANGE_RENEWAL_STATUS' => 'renewed',
          'DID_CHANGE_RENEWAL_PREF' => 'renewed', 'OFFER_REDEEMED' => 'renewed', 'PRICE_INCREASE' => 'renewed',
          'RENEWAL_EXTENDED' => 'renewed', 'REFUND_REVERSED' => 'renewed', 'INITIAL_BUY' => 'renewed',
          'INTERACTIVE_RENEWAL' => 'renewed', 'DID_RECOVER' => 'renewed', 'PRICE_INCREASE_CONSENT' => 'renewed',
          'DID_FAIL_TO_RENEW' => 'expired', 'EXPIRED' => 'expired', 'GRACE_PERIOD_EXPIRED' => 'expired',
          'CANCEL' => 'canceled', 'REFUND' => 'refund', 'REVOKE' => 'canceled'
        }.freeze
        MAX_DATE_MS = 8.64e15

        module_function

        def subscription_event(event)
          EVENT_TYPES.fetch(event.to_s) { event.to_s.downcase }
        end

        def setting(name, default_value)
          fallback = ENV.fetch(name, default_value)
          return fallback unless Molecule::Config.provider?

          value = Molecule::Config.get(name, fallback)
          value.nil? ? fallback : value
        end
      end

      # Apple App Store Server Notifications V2 parser.
      module AppleV2
        module_function

        def parse_v2_notification(signed_payload, trusted_root = AppleJws::APPLE_ROOT_CA_G3_DER, now: Time.now)
          payload = verify_outer(signed_payload, trusted_root, now)
          data = payload ? validate_outer(payload) : nil
          tx = data ? verify_transaction(data, trusted_root, now) : nil
          build_v2_result(payload[:notificationType], data, tx, trusted_root, now) if tx
        end

        def verify_outer(signed_payload, trusted_root, now)
          AppleJws.decode_and_verify_jws(signed_payload, trusted_root, now:)
        rescue StandardError => e
          Bond.logger.warn('Apple parseNotification (v2): signedPayload failed authentication — rejecting',
                           { error: e })
          nil
        end

        def validate_outer(payload)
          return nil if ignored_v2_type?(payload[:notificationType])

          data = payload[:data]
          data if data.is_a?(Hash) && data[:signedTransactionInfo] && valid_v2_bundle_and_env?(data)
        end

        def ignored_v2_type?(type)
          return true if type.to_s.empty? || type == 'CONSUMPTION_REQUEST'
          return false unless type == 'TEST'

          Bond.logger.info('Apple parseNotification (v2): received TEST notification — wiring is working.')
          true
        end

        def valid_v2_bundle_and_env?(data)
          bundle = AppleEvents.setting('APPLE_IAP_BUNDLE_ID', '')
          return false if bundle.empty? || data[:bundleId] != bundle

          env = data[:environment]
          return true if env == 'Production'

          env == 'Sandbox' && AppleEvents.setting('APPLE_ALLOW_SANDBOX_RECEIPTS', 'false') == 'true'
        end

        def verify_transaction(data, trusted_root, now)
          tx = AppleJws.decode_and_verify_jws(data[:signedTransactionInfo], trusted_root, now:)
          bundle = AppleEvents.setting('APPLE_IAP_BUNDLE_ID', '')
          tx if tx[:bundleId] == bundle && tx[:environment] == data[:environment]
        rescue StandardError => e
          Bond.logger.warn('Apple parseNotification (v2): signedTransactionInfo failed authentication — rejecting',
                           { error: e })
          nil
        end

        def build_v2_result(notification_type, data, txn, trusted_root, now)
          tx_id = txn[:originalTransactionId] || txn[:transactionId]
          return nil if tx_id.to_s.empty? || txn[:productId].to_s.empty?

          type = AppleEvents.subscription_event(notification_type)
          expires = valid_expiry_ms(txn[:expiresDate])
          return nil unless expiry_consistent?(type, expires, txn[:revocationDate], to_ms(now))

          format_v2_result(tx_id, txn[:productId], type, expires, decode_renewal(data, tx_id, trusted_root, now))
        end

        def to_ms(time) = (time.to_r * 1000).floor

        def format_v2_result(tx_id, product_id, type, expires, auto_renews)
          iso = expires ? Time.at(Rational(expires, 1000)).utc.iso8601(3) : nil
          { transactionId: tx_id, productId: product_id, type:, expiresAt: iso, autoRenews: auto_renews }.compact
        end

        def valid_expiry_ms(expires)
          expires if expires.is_a?(Numeric) && expires.finite? && expires.abs <= AppleEvents::MAX_DATE_MS
        end

        def expiry_consistent?(type, expires, revocation_date, now_ms)
          return renewed_valid?(expires, revocation_date, now_ms) if type == 'renewed'
          return expires.nil? || expires <= now_ms if type == 'expired'

          true
        end

        def renewed_valid?(expires, revocation_date, now_ms)
          !revocation_date && !expires.nil? && expires > now_ms
        end

        def decode_renewal(data, tx_id, trusted_root, now)
          return nil unless data[:signedRenewalInfo]

          info = AppleJws.decode_and_verify_jws(data[:signedRenewalInfo], trusted_root, now:)
          return nil unless renewal_matches?(info, tx_id, data[:environment])

          info[:autoRenewStatus] == 1 if [0, 1].include?(info[:autoRenewStatus])
        rescue StandardError => e
          Bond.logger.warn('Apple parseNotification (v2): signedRenewalInfo failed authentication — ignoring',
                           { error: e })
          nil
        end

        def renewal_matches?(info, tx_id, environment)
          id_ok = info[:originalTransactionId].nil? || info[:originalTransactionId] == tx_id
          env_ok = info[:environment].nil? || info[:environment] == environment
          id_ok && env_ok
        end
      end
    end
  end
end
