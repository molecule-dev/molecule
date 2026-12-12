# frozen_string_literal: true

require 'digest'
require 'time'
require 'uri'
require_relative '../../bond'
require_relative '../../payments'
require_relative 'google_auth'
require_relative 'google_rtdn'

module Molecule
  module Providers
    module Payments
      # Normalization and verification helpers for Google Play subscriptions.
      module GoogleNormalization
        ACTIVE_STATES = %w[SUBSCRIPTION_STATE_ACTIVE SUBSCRIPTION_STATE_IN_GRACE_PERIOD].freeze
        STATE_MAP = {
          'SUBSCRIPTION_STATE_PENDING' => 'pending', 'SUBSCRIPTION_STATE_ACTIVE' => 'active',
          'SUBSCRIPTION_STATE_PAUSED' => 'paused', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD' => 'active',
          'SUBSCRIPTION_STATE_ON_HOLD' => 'past_due', 'SUBSCRIPTION_STATE_CANCELED' => 'canceled',
          'SUBSCRIPTION_STATE_EXPIRED' => 'expired'
        }.freeze

        def subscription_active?(subscription)
          !subscription.nil? && ACTIVE_STATES.include?(subscription[:subscriptionState].to_s)
        end
        alias is_subscription_active subscription_active?

        def normalize_subscription(subscription, product_id)
          line_item = find_line_item(subscription, product_id)
          cancel_time = subscription.dig(:canceledStateContext, :userInitiatedCancellation, :cancelTime)
          { provider: 'google', subscriptionId: line_item&.dig(:latestSuccessfulOrderId) || '', productId: product_id,
            status: STATE_MAP.fetch(subscription[:subscriptionState].to_s, 'unknown'),
            isActive: subscription_active?(subscription), currentPeriodStart: iso_ms(subscription[:startTime]),
            currentPeriodEnd: iso_ms(line_item&.dig(:expiryTime)), willRenew: auto_renew?(line_item),
            canceledAt: iso_ms(cancel_time), rawData: subscription }.compact
        end

        private

        def find_line_item(sub, product_id) = sub[:lineItems]&.find { |item| item[:productId] == product_id }
        def auto_renew?(line_item) = line_item&.dig(:autoRenewingPlan, :autoRenewEnabled) == true

        def iso_ms(value)
          return nil if value.to_s.empty?

          (Time.parse(value).to_r * 1000).round
        rescue ArgumentError
          nil
        end

        def build_verified(sub, receipt, product_id, now_ms)
          line_item = find_line_item(sub, product_id)
          expires_ms = GoogleRtdn.parse_expiry_ms(line_item&.dig(:expiryTime))
          tx_id = GoogleRtdn.order_id(sub, line_item&.dig(:latestSuccessfulOrderId))
          return nil unless entitled?(line_item, sub[:subscriptionState], tx_id, expires_ms, now_ms)

          { productId: product_id, transactionId: tx_id, expiresAt: ms_to_iso(expires_ms),
            autoRenews: auto_renew?(line_item),
            data: { customerId: Digest::SHA256.hexdigest(receipt), subscriptionState: sub[:subscriptionState] } }
        end

        def ms_to_iso(millis) = Time.at(Rational(millis, 1000)).utc.iso8601(3)

        def entitled?(line_item, state, tx_id, expires_ms, now_ms)
          line_item && GoogleRtdn::ENTITLED_STATES.include?(state) && tx_id && expires_ms && expires_ms > now_ms
        end
      end

      # Google Play In-App Purchase payment provider implementing Android Publisher v3 and RTDN.
      class Google
        include GoogleNormalization

        def initialize(auth: GoogleAuth.new)
          @auth = auth
        end

        def provider_name = 'google'
        def verify_flow = 'receipt'
        def notification_flow = 'server-notification'

        def verify_subscription(_product_id, purchase_token)
          @auth.request('GET', "/purchases/subscriptionsv2/tokens/#{encode(purchase_token)}")
        rescue StandardError
          Bond.logger.error('Error verifying Google Play subscription.')
          raise
        end

        def verify_product(product_id, purchase_token)
          @auth.request('GET', "/purchases/products/#{encode(product_id)}/tokens/#{encode(purchase_token)}")
        rescue StandardError
          Bond.logger.error('Error verifying Google Play product purchase.')
          raise
        end

        def acknowledge_subscription(product_id, purchase_token)
          path = "/purchases/subscriptions/#{encode(product_id)}/tokens/#{encode(purchase_token)}:acknowledge"
          @auth.request('POST', path, body: {})
          nil
        rescue StandardError
          Bond.logger.error('Error acknowledging Google Play subscription.')
          raise
        end

        def acknowledge_product(product_id, purchase_token)
          path = "/purchases/products/#{encode(product_id)}/tokens/#{encode(purchase_token)}:acknowledge"
          @auth.request('POST', path, body: {})
          nil
        rescue StandardError
          Bond.logger.error('Error acknowledging Google Play product purchase.')
          raise
        end

        def verify_purchase(receipt, product_id, now_ms: (Time.now.to_f * 1000).floor)
          sub = verify_subscription(product_id, receipt)
          return nil unless sub

          verified = build_verified(sub, receipt, product_id, now_ms)
          ack_if_needed(sub, product_id, receipt) if verified
          verified
        rescue StandardError => e
          raise if Molecule::Payments.config_not_configured_error?(e)

          Bond.logger.error('Google Play: purchase verification failed.')
          nil
        end

        def parse_notification(body, now_ms: (Time.now.to_f * 1000).floor)
          data = GoogleRtdnSchema.decode_envelope(body)
          return nil unless data
          return log_test_notification if data[:testNotification]
          return nil if mismatched_package?(data)

          dispatch_rtdn(data, now_ms)
        rescue StandardError
          Bond.logger.error('Google Play: parseNotification error.')
          nil
        end

        private

        def encode(segment) = URI.encode_uri_component(segment.to_s)

        def ack_if_needed(sub, product_id, receipt)
          return if sub[:acknowledgementState] == 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED'

          acknowledge_subscription(product_id, receipt)
        rescue StandardError
          Bond.logger.error('Google Play: failed to acknowledge subscription.')
        end

        def log_test_notification
          Bond.logger.info('Google Play: received RTDN test notification — Pub/Sub wiring is working.')
          nil
        end

        def mismatched_package?(data)
          !data[:packageName].nil? && data[:packageName] != ENV.fetch('GOOGLE_PLAY_PACKAGE_NAME', nil)
        end

        def dispatch_rtdn(data, now_ms)
          return GoogleRtdn.parse_voided(data[:voidedPurchaseNotification]) if data[:voidedPurchaseNotification]
          return GoogleRtdn.parse_one_time(data[:oneTimeProductNotification], self) if data[:oneTimeProductNotification]

          sub = data[:subscriptionNotification]
          GoogleRtdn.parse_subscription(sub, self, now_ms:) if sub
        end
      end
    end
  end
end
