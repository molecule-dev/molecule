# frozen_string_literal: true

require 'json'
require 'time'
require 'uri'
require_relative '../../bond'
require_relative '../../config'
require_relative '../../http'
require_relative '../../payments'
require_relative '../../secrets'
require_relative 'revenuecat_webhook'

module Molecule
  module Providers
    module Payments
      # Error returned by the RevenueCat REST API (intentionally untagged).
      class RevenueCatApiError < StandardError
        attr_reader :status, :code

        def initialize(message, status, code = nil)
          @status = status
          @code = code
          super(message)
        end
      end

      # Normalization and selection helpers for RevenueCat subscriber payloads.
      module RevenueCatNormalization
        def get_effective_expiry(subscription)
          expires = to_ms(subscription[:expires_date])
          grace = to_ms(subscription[:grace_period_expires_date])
          return grace if expires.nil?
          return expires if grace.nil?

          [expires, grace].max
        end

        def get_store_transaction_id(subscription)
          id = subscription[:store_transaction_id]
          return nil if id.nil? || id == ''

          id.to_s
        end

        def find_subscription(subscriber, identifier)
          entitlement = subscriber.dig(:entitlements, identifier.to_sym)
          if entitlement
            prod = entitlement[:product_identifier]
            sub = subscriber.dig(:subscriptions, prod.to_sym)
            return sub ? { productId: prod, entitlementId: identifier, subscription: sub } : nil
          end

          find_by_product_id(subscriber, identifier)
        end

        def get_latest_subscription(subscriber)
          (subscriber[:subscriptions] || {}).reduce(nil) do |latest, (prod_key, sub)|
            exp = get_effective_expiry(sub)
            next latest unless newer_subscription?(latest, exp)

            find_subscription(subscriber, prod_key.to_s) || { productId: prod_key.to_s, subscription: sub }
          end
        end

        def newer_subscription?(latest, exp)
          return false unless exp
          return true unless latest

          exp > (get_effective_expiry(latest[:subscription]) || 0)
        end

        def subscription_active?(subscription, now_ms: (Time.now.to_f * 1000).floor)
          return false if !subscription || subscription[:refunded_at]

          exp = get_effective_expiry(subscription)
          !exp.nil? && exp > now_ms
        end
        alias is_subscription_active subscription_active?

        def will_subscription_renew?(subscription)
          !subscription[:unsubscribe_detected_at] && !subscription[:refunded_at]
        end

        def normalize_subscription_status(subscription, now_ms: (Time.now.to_f * 1000).floor)
          return 'canceled' if subscription[:refunded_at]
          return 'expired' unless subscription_active?(subscription, now_ms:)
          return 'paused' if subscription[:auto_resume_date]
          return 'past_due' if subscription[:billing_issues_detected_at]

          subscription[:period_type].to_s.downcase == 'trial' ? 'trialing' : 'active'
        end

        def normalize_subscription(product_id, subscription, now_ms: (Time.now.to_f * 1000).floor)
          status = normalize_subscription_status(subscription, now_ms:)
          { provider: 'revenuecat', subscriptionId: get_store_transaction_id(subscription) || product_id,
            productId: product_id, status:, isActive: %w[active trialing].include?(status),
            currentPeriodStart: to_ms(subscription[:purchase_date]),
            currentPeriodEnd: get_effective_expiry(subscription),
            willRenew: will_subscription_renew?(subscription),
            canceledAt: to_ms(subscription[:refunded_at]) || to_ms(subscription[:unsubscribe_detected_at]),
            rawData: subscription }.compact
        end

        private

        def find_by_product_id(subscriber, identifier)
          sub = subscriber.dig(:subscriptions, identifier.to_sym)
          return nil unless sub

          ent_key = (subscriber[:entitlements] || {}).find { |_, val| val[:product_identifier] == identifier }&.first
          { productId: identifier, entitlementId: ent_key&.to_s, subscription: sub }.compact
        end

        def to_ms(value)
          return nil if value.to_s.empty?

          (Time.parse(value).to_r * 1000).round
        rescue ArgumentError
          nil
        end
      end

      # RevenueCat v1 REST payment provider and authenticated webhook adapter.
      class RevenueCat
        include RevenueCatNormalization

        API_BASE_URL = 'https://api.revenuecat.com/v1'

        def self.sandbox_purchases_allowed?
          val = Molecule::Config.provider? ? Molecule::Config.get('REVENUECAT_ALLOW_SANDBOX', 'false') : nil
          (val || ENV.fetch('REVENUECAT_ALLOW_SANDBOX', 'false')) == 'true'
        end

        def provider_name = 'revenuecat'
        def verify_flow = 'receipt'
        def notification_flow = 'webhook'

        def base_url
          val = Molecule::Config.provider? ? Molecule::Config.get('REVENUECAT_BASE_URL', API_BASE_URL) : nil
          configured = val || ENV.fetch('REVENUECAT_BASE_URL', nil)
          (configured.to_s.empty? ? API_BASE_URL : configured).sub(%r{/+\z}, '')
        end

        def assert_purchase_environment_allowed(is_sandbox)
          return unless is_sandbox == true && !self.class.sandbox_purchases_allowed?

          Bond.logger.warn('Rejecting RevenueCat sandbox purchase (REVENUECAT_ALLOW_SANDBOX is not enabled)')
          raise 'Sandbox purchases are not accepted.'
        end

        def get_subscriber(app_user_id)
          api_key = require_secret_key
          url = "#{base_url}/subscribers/#{URI.encode_uri_component(app_user_id)}"
          headers = { 'Authorization' => "Bearer #{api_key}", 'Accept' => 'application/json' }
          response = Molecule::HTTP.get(url, headers:, responseType: 'text')
          parse_subscriber_body(response)
        rescue Molecule::HTTP::Error => e
          raise revenuecat_api_error(e)
        end

        def verify_receipt(receipt, product_id, now_ms: (Time.now.to_f * 1000).floor)
          subscriber = get_subscriber(receipt).fetch(:subscriber)
          match = find_subscription(subscriber, product_id)
          return nil unless match

          assert_purchase_environment_allowed(match[:subscription][:is_sandbox])
          return nil unless subscription_active?(match[:subscription], now_ms:)

          build_verified(receipt, subscriber, match)
        rescue StandardError => e
          raise if Molecule::Payments.config_not_configured_error?(e)

          Bond.logger.error('RevenueCat bondAdapter verifyReceipt error')
          nil
        end

        def handle_webhook_event(req, now: (Time.now.to_f * 1000).floor)
          request = req.is_a?(Hash) ? req.transform_keys(&:to_sym) : {}
          raw = extract_raw_body(request)
          return nil if raw.nil?

          bytes = raw.is_a?(String) ? raw : JSON.generate(raw)
          return nil unless RevenueCatWebhook.authenticate_webhook?(bytes, request[:headers], now:)

          RevenueCatWebhook.parse_webhook_event(parse_webhook_payload(raw), now:)
        rescue StandardError
          Bond.logger.error('RevenueCat bondAdapter handleWebhookEvent error')
          nil
        end

        def extract_raw_body(request) = request.key?(:rawBody) ? request[:rawBody] : request[:body]

        def parse_webhook_payload(raw)
          raw.is_a?(String) ? JSON.parse(raw, symbolize_names: true) : symbolize_deep(raw)
        end

        private

        def require_secret_key
          key = ENV.fetch('REVENUECAT_SECRET_API_KEY', nil)
          return key unless key.to_s.empty?

          Secrets.register_package('@molecule/api-payments-revenuecat')
          raise Secrets.config_not_configured_error('REVENUECAT_SECRET_API_KEY', 'payments')
        end

        def parse_subscriber_body(response)
          body = safe_json(response[:data])
          return body if body&.dig(:subscriber)

          raise RevenueCatApiError.new('RevenueCat response contained no subscriber object.', response[:status])
        end

        def revenuecat_api_error(error)
          res = error.response || {}
          body = safe_json(res[:data]) || {}
          code = body.key?(:code) ? body[:code].to_s : nil
          RevenueCatApiError.new(body[:message] || "RevenueCat responded with #{res[:status]}.", res[:status].to_i,
                                 code)
        end

        def safe_json(raw)
          return raw if raw.is_a?(Hash)
          return nil if raw.to_s.empty?

          JSON.parse(raw, symbolize_names: true)
        rescue JSON::ParserError
          nil
        end

        def build_verified(receipt, subscriber, match)
          sub = match[:subscription]
          exp = get_effective_expiry(sub)
          expires = exp && exp.abs <= 8.64e15 ? Time.at(Rational(exp, 1000)).utc.iso8601(3) : nil
          { productId: match[:productId], priceId: match[:entitlementId], transactionId: get_store_transaction_id(sub),
            expiresAt: expires, autoRenews: will_subscription_renew?(sub),
            data: { customerId: subscriber[:original_app_user_id] || receipt, appUserId: receipt,
                    entitlementId: match[:entitlementId], subscription: sub }.compact }.compact
        end

        def symbolize_deep(value)
          return value.transform_keys(&:to_sym).transform_values { |item| symbolize_deep(item) } if value.is_a?(Hash)
          return value.map { |item| symbolize_deep(item) } if value.is_a?(Array)

          value
        end
      end
    end
  end
end
