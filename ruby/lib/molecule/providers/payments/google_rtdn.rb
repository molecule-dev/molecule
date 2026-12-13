# frozen_string_literal: true

require 'base64'
require 'digest'
require 'json'
require 'time'
require_relative '../../bond'

module Molecule
  module Providers
    module Payments
      # Validation and decoding for Google Play Real-Time Developer Notifications (RTDN).
      module GoogleRtdnSchema
        SUB_FIELDS = { notificationType: Numeric, purchaseToken: String, subscriptionId: String }.freeze
        OTP_FIELDS = { version: String, notificationType: Numeric, purchaseToken: String, sku: String }.freeze
        VOID_FIELDS = { purchaseToken: String, orderId: String, productType: Numeric, refundType: Numeric }.freeze
        TEST_FIELDS = { version: String }.freeze
        ROOT_FIELDS = { packageName: String, eventTimeMillis: String }.freeze

        module_function

        def decode_envelope(body)
          raw = extract_raw_data(body)
          return nil unless raw

          data = raw.is_a?(String) ? JSON.parse(Base64.decode64(raw), symbolize_names: true) : symbolize(raw)
          valid_rtdn?(data) ? data : nil
        end

        def extract_raw_data(body)
          return nil unless body.is_a?(Hash)

          message = body[:message] || body['message']
          message[:data] || message['data'] if message.is_a?(Hash)
        end

        def symbolize(value)
          return value.transform_keys(&:to_sym).transform_values { |item| symbolize(item) } if value.is_a?(Hash)

          value
        end

        def valid_rtdn?(data)
          return false unless data.is_a?(Hash)

          matches_fields?(data[:subscriptionNotification], SUB_FIELDS) &&
            matches_fields?(data[:oneTimeProductNotification], OTP_FIELDS) &&
            matches_fields?(data[:voidedPurchaseNotification], VOID_FIELDS) &&
            matches_fields?(data[:testNotification], TEST_FIELDS) &&
            matches_fields?(data, ROOT_FIELDS)
        end

        def matches_fields?(value, schema)
          return true if value.nil?
          return false unless value.is_a?(Hash)

          schema.all? { |key, klass| value[key].nil? || value[key].is_a?(klass) }
        end
      end

      # Event dispatch and normalization for Google Play RTDN callbacks.
      module GoogleRtdn
        SUBSCRIPTION_TYPES = {
          1 => 'renewed', 2 => 'renewed', 3 => 'unsubscribed', 4 => 'renewed', 5 => 'on_hold',
          6 => 'grace_period', 7 => 'renewed', 8 => 'price_change', 9 => 'deferred',
          10 => 'paused', 11 => 'paused', 12 => 'revoked', 13 => 'expired'
        }.freeze
        ONE_TIME_TYPES = { 1 => 'purchased', 2 => 'canceled' }.freeze
        ENTITLED_STATES = %w[
          SUBSCRIPTION_STATE_ACTIVE SUBSCRIPTION_STATE_IN_GRACE_PERIOD SUBSCRIPTION_STATE_CANCELED
        ].freeze

        module_function

        def parse_expiry_ms(value)
          return nil unless value.is_a?(String) && /(?:Z|[+-]\d{2}:\d{2})\z/.match?(value)

          (Time.iso8601(value).to_r * 1000).round
        rescue ArgumentError
          nil
        end

        def order_id(subscription, latest_order)
          return latest_order unless latest_order.to_s.empty?

          legacy = subscription[:latestOrderId]
          legacy if legacy.is_a?(String) && !legacy.empty?
        end

        def parse_voided(notification)
          if notification[:orderId].to_s.empty? || notification[:purchaseToken].to_s.empty?
            Bond.logger.warn('Google Play: parseNotification (voided purchase) missing orderId/purchaseToken')
            return nil
          end

          { transactionId: notification[:orderId], type: 'refund' }
        end

        def parse_one_time(notification, provider)
          type = ONE_TIME_TYPES[notification[:notificationType]]
          return nil if !type || notification[:purchaseToken].to_s.empty? || notification[:sku].to_s.empty?

          purchase = safe_verify_product(provider, notification)
          return nil unless valid_one_time_purchase?(purchase, type)

          ack_one_time_if_needed(provider, notification, purchase, type)
          { transactionId: purchase[:orderId], productId: notification[:sku], type: }
        end

        def safe_verify_product(provider, notification)
          provider.verify_product(notification[:sku], notification[:purchaseToken])
        rescue StandardError
          Bond.logger.error('Google Play: parseNotification (one-time product) verify error.')
          nil
        end

        def valid_one_time_purchase?(purchase, type)
          purchase && !purchase[:orderId].to_s.empty? && purchase[:purchaseState] == (type == 'purchased' ? 0 : 1)
        end

        def ack_one_time_if_needed(provider, notification, purchase, type)
          return unless type == 'purchased' && purchase[:acknowledgementState] != 1

          provider.acknowledge_product(notification[:sku], notification[:purchaseToken])
        rescue StandardError
          Bond.logger.error('Google Play: failed to acknowledge one-time product.')
        end

        def parse_subscription(notification, provider, now_ms: (Time.now.to_f * 1000).floor)
          type = SUBSCRIPTION_TYPES[notification[:notificationType]]
          return nil if !type || notification[:purchaseToken].to_s.empty? || notification[:subscriptionId].to_s.empty?

          sub = safe_verify_sub(provider, notification)
          build_sub_event(sub, notification, type, now_ms) if sub
        end

        def safe_verify_sub(provider, notification)
          provider.verify_subscription(notification[:subscriptionId], notification[:purchaseToken])
        rescue StandardError
          Bond.logger.error('Google Play: parseNotification verify error.')
          nil
        end

        def build_sub_event(sub, notification, type, now_ms)
          line_item = sub[:lineItems]&.find { |item| item[:productId] == notification[:subscriptionId] }
          tx_id = line_item ? order_id(sub, line_item[:latestSuccessfulOrderId]) : nil
          return nil unless line_item && tx_id

          expires_ms = parse_expiry_ms(line_item[:expiryTime])
          return nil if inconsistent_rtdn?(sub, expires_ms, type, now_ms)

          format_sub_event(tx_id, notification, line_item, type, expires_ms)
        end

        def inconsistent_rtdn?(sub, expires_ms, type, now_ms)
          entitled = ENTITLED_STATES.include?(sub[:subscriptionState].to_s) && !expires_ms.nil? && expires_ms > now_ms
          %w[revoked expired].include?(type) == entitled
        end

        def format_sub_event(tx_id, notification, line_item, type, expires_ms)
          { transactionId: tx_id, productId: notification[:subscriptionId],
            customerId: Digest::SHA256.hexdigest(notification[:purchaseToken]), type:,
            expiresAt: expires_ms ? Time.at(Rational(expires_ms, 1000)).utc.iso8601(3) : nil,
            autoRenews: line_item.dig(:autoRenewingPlan, :autoRenewEnabled) == true }.compact
        end
      end
    end
  end
end
